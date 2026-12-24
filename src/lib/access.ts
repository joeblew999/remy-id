// Who is calling, and which scopes (src/lib/scopes.ts) that caller holds (plans/scopes.md).
// The transports build the credential (/api/rpc: browser session, signed CLI or anonymous;
// /api/mcp: an OAuth token or a browser session; the REST face: also a registration credential and
// the legacy HMAC on POST /api/clients) and the `authorize` middleware (src/app/rpc.ts) asks
// effectiveScopes().
//
//   Anonymous                                     → none
//   Browser session                               → account:* (+ every admin scope for staff)
//   Signed CLI (oRPC HMAC with BETTER_AUTH_SECRET) → every admin scope
//   Registration credential (POST /api/clients)   → clients:write, for clients.register of its one
//                                                   client only (src/lib/registration-credentials.ts)
//   Legacy HMAC (POST /api/clients only)          → clients:write
//   OAuth token for the MCP connector, user staff → the token's scopes that may ride on a token
//
// "Staff" is ADMIN_EMAILS; the staff-only *login* gate for OAuth clients (src/lib/staff-gate.ts)
// is a separate thing and stays separate.
import { isAdminEmail } from "./admin";
import type { RemyIdEnv } from "./admin";
import { registrationActor } from "./admin-catalog";
import { ADMIN_SCOPES, SELF_SCOPES, isBearerScope, isScope } from "./scopes";
import type { Scope } from "./scopes";

/** The signed-in person behind a browser session. */
export interface SessionUser {
  id: string;
  email: string;
  name: string | null;
  emailVerified: boolean;
}

export type Credential =
  | { kind: "anonymous" }
  /** A Better Auth browser session (cookie); `sessionId` tells "this device" apart. */
  | { kind: "session"; user: SessionUser; sessionId: string }
  /** `fnox exec -- bun run …`: a request signed with BETTER_AUTH_SECRET, acting as `email`. */
  | { kind: "signed-cli"; email: string | null }
  /** The historical `${ts}.${body}` HMAC that `bun run register:client` used on POST /api/clients. */
  | { kind: "legacy-hmac" }
  /**
   * A registration credential staff issued for one client (`Authorization: Bearer remyid_reg_…` on
   * POST /api/clients): it may register or update that client only.
   */
  | { kind: "registration"; credentialId: string; clientId: string }
  /** An OAuth access token Remy ID issued to `clientId` for this user, with its granted scopes. */
  | {
      kind: "user-token";
      userId: string;
      email: string;
      clientId: string;
      scopes: ReadonlyArray<string>;
    };

export type CredentialKind = Credential["kind"];

export const ANONYMOUS: Credential = { kind: "anonymous" };

/** The audit actor for the legacy HMAC (unchanged from the old REST route). */
export const LEGACY_HMAC_ACTOR = "cli/hmac";

/**
 * The email a credential acts as (lower-cased), the legacy HMAC's actor name, a registration
 * credential's (`registration/<id>`), or null.
 */
export function credentialEmail(credential: Credential): string | null {
  switch (credential.kind) {
    case "anonymous": {
      return null;
    }
    case "session": {
      return credential.user.email.trim().toLowerCase();
    }
    case "signed-cli": {
      return credential.email?.trim().toLowerCase() || null;
    }
    case "legacy-hmac": {
      return LEGACY_HMAC_ACTOR;
    }
    case "registration": {
      return registrationActor(credential.credentialId);
    }
    case "user-token": {
      return credential.email.trim().toLowerCase();
    }
  }
}

/** The first ADMIN_EMAILS entry: who a signed CLI request acts as. */
export function firstAdminEmail(env: RemyIdEnv): string | null {
  return (env.ADMIN_EMAILS ?? "").split(",")[0]?.trim().toLowerCase() || null;
}

/** Scopes a token's `scope` list grants: Remy ID scopes that may ride on a token, nothing else. */
export function tokenScopes(granted: ReadonlyArray<string>): Array<Scope> {
  return [...new Set(granted)].filter(isScope).filter(isBearerScope);
}

/** Which scopes this caller holds right now (ADMIN_EMAILS is read on every call). */
export async function effectiveScopes(
  credential: Credential,
  env: RemyIdEnv,
): Promise<ReadonlySet<Scope>> {
  switch (credential.kind) {
    case "anonymous": {
      return new Set();
    }
    case "session": {
      const staff = await isAdminEmail(credential.user.email, env);
      return new Set([...SELF_SCOPES, ...(staff ? ADMIN_SCOPES : [])]);
    }
    case "signed-cli": {
      return new Set(ADMIN_SCOPES);
    }
    case "legacy-hmac":
    case "registration": {
      // A registration credential only ever reaches clients.register (authorize in src/app/rpc.ts),
      // and there only its own client (registerClient).
      return new Set<Scope>(["clients:write"]);
    }
    case "user-token": {
      // A token outlives a change to ADMIN_EMAILS: someone removed from staff holds nothing.
      const staff = await isAdminEmail(credential.email, env);
      return new Set(staff ? tokenScopes(credential.scopes) : []);
    }
  }
}

/**
 * True when the request says it comes from this origin: its Origin header, else its Referer's
 * origin. Neither means no: a cookie write must show where it came from (browsers send Origin on
 * every POST; the CLI sends it with a stored session). Void's own admin does the same (csrf.ts).
 */
export function isSameOrigin(req: Request): boolean {
  const own = new URL(req.url).origin;
  const origin = req.headers.get("origin");
  if (origin) {
    return origin === own;
  }
  const referer = req.headers.get("referer");
  if (!referer) {
    return false;
  }
  try {
    return new URL(referer).origin === own;
  } catch {
    return false;
  }
}

/** Who is calling, for `account.me`. */
export interface Me {
  /** A browser session. The signed CLI and MCP tokens have no session: false, with their scopes. */
  signedIn: boolean;
  isAdmin: boolean;
  user: SessionUser | null;
  scopes: Array<Scope>;
}

export async function meOf(credential: Credential, env: RemyIdEnv): Promise<Me> {
  const scopes = [...(await effectiveScopes(credential, env))];
  if (credential.kind !== "session") {
    return { signedIn: false, isAdmin: false, user: null, scopes };
  }
  return {
    signedIn: true,
    isAdmin: await isAdminEmail(credential.user.email, env),
    user: credential.user,
    scopes,
  };
}
