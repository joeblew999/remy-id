// The one oRPC implementer every router builds on (plans/scopes.md). `os` carries the `authorize`
// middleware, so each procedure enforces its contract access rule (src/contract/access.ts) with
// the caller's scopes (src/lib/access.ts) before its handler runs, the same for /api/rpc (Web and
// CLI), /api/mcp and the REST face.
//
//   export const fooRouter = { list: os.foo.list.handler(({ context }) => …adminOf(context)…) };
//   export const router = assemble({ ...fooRouter });   // never os.router(): authorize twice
//
// authorize: no rule → INTERNAL; anonymous rule → continue; a session caller's write from another
// site → FORBIDDEN "Invalid origin"; scope missing → UNAUTHORIZED (no caller, or a self scope
// without a browser session) / FORBIDDEN (not staff, or the token lacks the scope); otherwise
// continue with `admin` (admin scopes) or `self` (account scopes), read with adminOf / selfOf.
import { ORPCError, implement } from "@orpc/server";
import { contract } from "../contract";
import { getAccessRule } from "../contract/access";
import type { AccessRule } from "../contract/access";
import { credentialEmail, effectiveScopes, isSameOrigin, tokenScopes } from "../lib/access";
import type { Credential } from "../lib/access";
import { ADMIN_MESSAGES, isAdminError, requireDb } from "../lib/admin";
import type { AdminErrorStatus, D1DatabaseLike } from "../lib/admin";
import { extractRequestMeta } from "../lib/audit";
import type { RequestMeta } from "../lib/audit";
import { remyIdEnv } from "../lib/env";
import { SCOPES } from "../lib/scopes";
import type { AuthWithContext } from "../lib/security-events";
import type { Scope } from "../lib/scopes";
import type { AccountAuthPort } from "./account-auth";

/** What every transport hands oRPC. Only server code builds it, so no client can set it. */
export interface RpcContext {
  credential: Credential;
  env: unknown;
  /** The HTTP request (Origin check for session writes, audit IP/country/user agent). */
  request?: Request;
  /**
   * This request's Better Auth instance (`getAuth(c)`): signs the notices an identity change sends
   * apps (users.disable/enable/delete, account.delete; src/app/lifecycle.ts).
   */
  auth?: AuthWithContext;
  /**
   * Better Auth's account linking for a browser session (account.methods.*; src/app/account-auth.ts).
   * Absent on other transports.
   */
  account?: AccountAuthPort;
}

/** An admin procedure's caller: the audit actor, the database and the request's audit meta. */
export interface AdminScope {
  /** Lower-cased email the caller acts as (`cli/hmac` for the legacy HMAC). */
  email: string;
  db: D1DatabaseLike;
  meta: RequestMeta;
}

/** The person behind a browser session, and the session (device) the request was made with. */
export interface AccountCaller {
  userId: string;
  sessionId: string;
  email: string;
  name: string | null;
  emailVerified: boolean;
}

/** An account procedure's caller: always a browser session acting on its own account. */
export interface SelfScope {
  caller: AccountCaller;
  db: D1DatabaseLike;
  meta: RequestMeta;
}

export interface Access {
  /** Every scope the caller holds (anonymous procedures read it for their fuller answer). */
  scopes: ReadonlySet<Scope>;
  admin?: AdminScope;
  self?: SelfScope;
}

export function missingScopeMessage(scope: Scope): string {
  return `Missing scope: ${scope}`;
}

const ORPC_CODE: Record<AdminErrorStatus, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  500: "INTERNAL_SERVER_ERROR",
};

/** AdminError (400/404/...) → the matching ORPCError; anything else is rethrown unchanged. */
function rethrowAsOrpc(error: unknown): never {
  if (isAdminError(error)) {
    throw new ORPCError(ORPC_CODE[error.adminStatus], { message: error.message });
  }
  throw error;
}

/** Runs synchronous domain code, converting AdminError into ORPCError. */
export function runAdmin<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    return rethrowAsOrpc(error);
  }
}

/** Runs async domain code, converting AdminError into ORPCError. */
export async function runAdminAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    return rethrowAsOrpc(error);
  }
}

function signIn(): ORPCError<string, unknown> {
  return new ORPCError("UNAUTHORIZED", { message: ADMIN_MESSAGES.signInRequired });
}

/** Why a caller without `scope` is refused. */
function refusal(credential: Credential, scope: Scope): ORPCError<string, unknown> {
  if (credential.kind === "anonymous") {
    return signIn();
  }
  if (SCOPES[scope].holder === "self" && credential.kind !== "session") {
    // Account procedures act on a browser session's own account: other callers have none.
    return signIn();
  }
  if (credential.kind === "session") {
    return new ORPCError("FORBIDDEN", { message: ADMIN_MESSAGES.adminRequired });
  }
  if (credential.kind === "user-token" && tokenScopes(credential.scopes).includes(scope)) {
    // The token carries the scope but its user is no longer staff.
    return new ORPCError("FORBIDDEN", { message: ADMIN_MESSAGES.adminRequired });
  }
  return new ORPCError("FORBIDDEN", { message: missingScopeMessage(scope) });
}

const base = implement(contract).$context<RpcContext>();

/**
 * What `rule` lets this caller do, or the ORPCError that refuses them. The `authorize` middleware
 * runs it on every call; the REST face (src/app/rest-face.ts) also runs it before reading the body,
 * so "who are you" errors still come before "bad input" ones there, as they always did.
 */
export async function grantAccess(context: RpcContext, rule: AccessRule): Promise<Access> {
  const env = remyIdEnv(context.env);
  const { credential } = context;
  const scopes = await effectiveScopes(credential, env);
  if (rule.kind === "anonymous") {
    return { scopes };
  }
  const { scope } = rule;
  // CSRF: a browser sends its cookie with a cross-site request, so a session's writes must come
  // from Remy ID's own pages. Tokens and signed requests are not ambient credentials.
  if (
    credential.kind === "session" &&
    SCOPES[scope].kind !== "read" &&
    context.request &&
    !isSameOrigin(context.request)
  ) {
    throw new ORPCError("FORBIDDEN", { message: ADMIN_MESSAGES.invalidOrigin });
  }
  if (!scopes.has(scope)) {
    throw refusal(credential, scope);
  }
  const db = runAdmin(() => requireDb(env));
  const meta = extractRequestMeta(context.request ?? null);
  if (SCOPES[scope].holder === "self") {
    if (credential.kind !== "session") {
      throw refusal(credential, scope);
    }
    const caller: AccountCaller = {
      userId: credential.user.id,
      sessionId: credential.sessionId,
      email: credential.user.email,
      name: credential.user.name,
      emailVerified: credential.user.emailVerified,
    };
    return { scopes, self: { caller, db, meta } };
  }
  const email = credentialEmail(credential);
  if (!email) {
    throw refusal(credential, scope);
  }
  return { scopes, admin: { email, db, meta } };
}

export const authorize = base.middleware(async ({ context, procedure, next }) => {
  const rule = getAccessRule(procedure);
  if (!rule) {
    // Default deny: tests/unity.test.ts fails on a procedure without a rule before it ships.
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "This procedure has no access rule" });
  }
  const access = await grantAccess(context, rule);
  return next({ context: { access } });
});

/** Build every procedure on this: `os.<area>.<name>.handler(...)`. */
export const os = base.use(authorize);

/**
 * Turns the routers into the root router (attaches the contract, adds no middleware). Never
 * `os.router()`: it would run authorize a second time on every procedure.
 */
export const assemble = base.router;

/** The admin caller of a procedure whose rule is an admin scope. */
export function adminOf(context: { access: Access }): AdminScope {
  if (!context.access.admin) {
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Not an admin procedure" });
  }
  return context.access.admin;
}

/** The browser-session caller of a procedure whose rule is an account scope. */
export function selfOf(context: { access: Access }): SelfScope {
  if (!context.access.self) {
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Not an account procedure" });
  }
  return context.access.self;
}
