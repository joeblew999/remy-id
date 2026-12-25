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
// without a browser session) / FORBIDDEN (not staff, or the token lacks the scope); a registration
// credential on anything but clients.register → FORBIDDEN; otherwise continue with `admin` (admin
// scopes) or `self` (account scopes), read with adminOf / selfOf.
//
// Then the audit door (plans/void-follow-ups.md item 2, after Void's executeAuditedMutation): a
// procedure whose scope is write or destructive writes a `pending` audit row (actor, procedure
// path, its declared target, request meta) BEFORE its handler runs, and a failed insert stops the
// change; then it closes the row `success`, or `failed` with the oRPC code. A refused caller writes
// nothing (authorize runs first). Handlers hand `context.audit` to domain code (recordAudit), so
// each call is one row with the exact event and its words.
import { ORPCError, implement } from "@orpc/server";
import { contract } from "../contract";
import { getAccessRule, getAuditTarget } from "../contract/access";
import type { AccessRule, AuditTarget } from "../contract/access";
import { credentialEmail, effectiveScopes, isSameOrigin, tokenScopes } from "../lib/access";
import type { Credential } from "../lib/access";
import { ADMIN_MESSAGES, isAdminError } from "../lib/admin";
import type { AdminErrorStatus } from "../lib/admin";
import { auditNote, closeAudit, extractRequestMeta, openAudit } from "../lib/audit";
import type { RequestMeta } from "../lib/audit";
import { remyIdEnv } from "../lib/env";
import { logEvent } from "../lib/log";
import type { LogOutcome } from "../lib/log";
import { recordMetric } from "../lib/metrics";
import { SCOPES } from "../lib/scopes";
import { staffCheck } from "../lib/staff";
import type { AuthWithContext } from "../lib/security-events";
import type { Scope } from "../lib/scopes";
import type { RegistrationGrant } from "../lib/registration-credentials";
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

/** An admin procedure's caller: the audit actor and the request's audit meta (queries use `void/db`). */
export interface AdminScope {
  /**
   * Lower-cased email the caller acts as (`cli/hmac` for the legacy HMAC, `registration/<id>` for
   * a registration credential).
   */
  email: string;
  meta: RequestMeta;
  /**
   * Set for a registration credential: the one client it may register (clients.register hands it
   * to registerClient, which keeps the call to that client).
   */
  registration?: RegistrationGrant;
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
  if (credential.kind === "cli-token") {
    // A command-line sign-in holds the person's staff scopes, so this person isn't staff.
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
  const scopes = await effectiveScopes(credential, staffCheck(env));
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
    return { scopes, self: { caller, meta } };
  }
  const email = credentialEmail(credential);
  if (!email) {
    throw refusal(credential, scope);
  }
  if (credential.kind === "registration") {
    const registration = { credentialId: credential.credentialId, clientId: credential.clientId };
    return { scopes, admin: { email, meta, registration } };
  }
  return { scopes, admin: { email, meta } };
}

/** The one procedure a registration credential may call (the REST face's POST /api/clients). */
export const REGISTRATION_PROCEDURE = "clients.register";

export const REGISTRATION_ONLY_MESSAGE =
  "A registration credential can only register or update its own client.";

/** Each procedure's path in the root router ("clients.update"), recorded by nameProcedures. */
const procedurePaths = new WeakMap<object, string>();

export const authorize = base.middleware(async ({ context, procedure, path, next }) => {
  const rule = getAccessRule(procedure);
  if (!rule) {
    // Default deny: tests/unity.test.ts fails on a procedure without a rule before it ships.
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "This procedure has no access rule" });
  }
  const access = await grantAccess(context, rule);
  // Before the audit door: a registration credential that strays writes no row.
  if (
    access.admin?.registration &&
    (procedurePaths.get(procedure) ?? path.join(".")) !== REGISTRATION_PROCEDURE
  ) {
    throw new ORPCError("FORBIDDEN", { message: REGISTRATION_ONLY_MESSAGE });
  }
  return next({ context: { access } });
});

/** The id a procedure's audit target declaration names, read from that one input field only. */
function fieldOf(value: unknown, field: string): string | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const found: unknown = Object.entries(value).find(([key]) => key === field)?.[1];
  return typeof found === "string" && found.trim() ? found.trim() : null;
}

function intendedTarget(target: AuditTarget, input: unknown, access: Access): string | null {
  if ("fixed" in target) {
    return target.fixed;
  }
  if ("self" in target) {
    return access.self?.caller.userId ?? null;
  }
  return fieldOf(input, target.input);
}

/** Who the row names as the actor, and the request's meta: whoever authorize let in. */
function auditActor(access: Access): { email: string | null; meta: RequestMeta } {
  if (access.admin) {
    return access.admin;
  }
  if (access.self) {
    return { email: access.self.caller.email, meta: access.self.meta };
  }
  return { email: null, meta: extractRequestMeta(null) };
}

/** Whether `procedure` changes something: its access rule is a write or destructive scope. */
export function isAuditedRule(rule: AccessRule | undefined): boolean {
  return rule?.kind === "scope" && SCOPES[rule.scope].kind !== "read";
}

/** What the caller was told: the ORPCError's code and words, or an internal error (no words). */
function failureOf(error: unknown): { code: string; error: string | null } {
  if (error instanceof ORPCError) {
    const code: unknown = error.code;
    return {
      code: typeof code === "string" ? code : "INTERNAL_SERVER_ERROR",
      error: error.message || null,
    };
  }
  return { code: "INTERNAL_SERVER_ERROR", error: null };
}

/** A change's log outcome: an internal error is a bug or an outage, any other code the caller's. */
function changeOutcome(status: "success" | "failed", code: string | null | undefined): LogOutcome {
  if (status === "success") {
    return "ok";
  }
  return code === "INTERNAL_SERVER_ERROR" ? "error" : "failed";
}

/**
 * Records every procedure's path for the audit door (router.ts wraps the root router in it):
 * `call(procedure)` passes no path, the transports do; both name the row the same.
 */
export function nameProcedures<T extends object>(router: T): T {
  const walk = (node: unknown, path: ReadonlyArray<string>): void => {
    if (typeof node !== "object" || node === null) {
      return;
    }
    if ("~orpc" in node) {
      procedurePaths.set(node, path.join("."));
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      walk(child, [...path, key]);
    }
  };
  walk(router, []);
  return router;
}

/** The audit door: runs after authorize, so its context has the caller's access. */
export const auditDoor = implement(contract)
  .$context<RpcContext & { access: Access }>()
  .middleware(async ({ context, procedure, path, next }, input) => {
    const audit = auditNote();
    if (!isAuditedRule(getAccessRule(procedure))) {
      return next({ context: { audit } });
    }
    const target = getAuditTarget(procedure);
    if (!target) {
      // Default deny, like a missing access rule: tests/audit-door.test.ts fails on it first.
      throw new ORPCError("INTERNAL_SERVER_ERROR", {
        message: "This procedure has no audit target",
      });
    }
    const name = procedurePaths.get(procedure) ?? path.join(".");
    const actor = auditActor(context.access);
    const intended = intendedTarget(target, input, context.access);
    const started = Date.now();
    let id: string;
    try {
      id = await openAudit({
        procedure: name,
        actorEmail: actor.email,
        target: intended,
        meta: actor.meta,
      });
    } catch (error) {
      // Fail closed: a change the audit log can't record is not made.
      logEvent("rpc.change", {
        outcome: "error",
        procedure: name,
        code: "audit_open_failed",
        error,
      });
      throw new ORPCError("INTERNAL_SERVER_ERROR", {
        message: "The audit log could not record this change, so it was not made.",
        cause: error,
      });
    }
    /** Closing never changes the call's outcome: a row left pending is the sign to look. */
    const close = async (outcome: Omit<Parameters<typeof closeAudit>[1], "procedure" | "note">) => {
      // Counted too (src/lib/metrics.ts): which staff changes, and how they ended. No actor.
      recordMetric(
        {
          event: "admin_change",
          kind: name,
          outcome: outcome.status === "success" ? "success" : "failure",
          reason: outcome.code ?? null,
        },
        context.request ?? null,
      );
      try {
        await closeAudit(id, { procedure: name, note: audit, ...outcome });
      } catch (error) {
        // The row stays pending.
        logEvent("rpc.change", {
          outcome: "error",
          procedure: name,
          code: "audit_close_failed",
          auditId: id,
          error,
        });
      }
      // And one log line per change (src/lib/log.ts): the procedure, how it ended, its time and
      // row. No actor or target: the row has them, for staff.
      logEvent("rpc.change", {
        outcome: changeOutcome(outcome.status, outcome.code),
        procedure: name,
        code: outcome.code ?? null,
        durationMs: Date.now() - started,
        auditId: id,
      });
    };
    try {
      const result = await next({ context: { audit } });
      const learnt =
        intended === null && "input" in target ? fieldOf(result.output, target.input) : null;
      await close({ status: "success", ...(learnt ? { target: learnt } : null) });
      return result;
    } catch (error) {
      await close({ status: "failed", ...failureOf(error) });
      throw error;
    }
  });

/** Build every procedure on this: `os.<area>.<name>.handler(...)`. Runs authorize, then the audit door. */
export const os = base.use(authorize).use(auditDoor);

/**
 * Turns the routers into the root router (attaches the contract, adds no middleware). Never
 * `os.router()`: it would run authorize and the audit door a second time on every procedure.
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
