// Who is calling, and which scopes (src/lib/scopes.ts) that caller holds (plans/scopes.md).
// The transports build the credential (/api/rpc: browser session, a person's command-line sign-in,
// signed CLI or anonymous;
// /api/mcp: an OAuth token or a browser session; the REST face: also a registration credential and
// the legacy HMAC on POST /api/clients) and the `authorize` middleware (src/app/rpc.ts) asks
// effectiveScopes().
//
//   Anonymous                                     → none
//   Browser session                               → account:* (+ every admin scope for staff)
//   Command-line sign-in (`bun run admin login`) → every admin scope while the person is staff
//   Signed CLI (oRPC HMAC with BETTER_AUTH_SECRET) → every admin scope (automation only)
//   Registration credential (POST /api/clients)   → clients:write, for clients.register of its one
//                                                   client only (src/lib/registration-credentials.ts)
//   Legacy HMAC (POST /api/clients only)          → clients:write
//   OAuth token for the MCP connector, user staff → the token's scopes that may ride on a token
//
// "Staff" is ADMIN_EMAILS plus the staff added in /admin/users, asked through the one check
// (src/lib/staff.ts isStaff), which callers hand in as `isStaff`: this module loads no database code
// (the contract and pages import its types). The staff-only *login* gate for OAuth clients
// (src/lib/staff-gate.ts) is a separate thing and stays separate.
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
    }
  /**
   * A person's own command-line sign-in (`bun run admin login`): an access token Remy ID issued to
   * the target's command-line client (`<worker>-cli`, setup item `cli`), sent as a bearer token on
   * /api/rpc. It acts as that person, with every admin scope while they are staff.
   */
  | { kind: "cli-token"; userId: string; email: string; clientId: string };

/** The one staff check (src/lib/staff.ts isStaff, bound to the request's env). */
export type StaffCheck = (email: string | null | undefined) => Promise<boolean>;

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
    case "user-token":
    case "cli-token": {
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

/** Which scopes this caller holds right now (staff is checked on every call). */
export async function effectiveScopes(
  credential: Credential,
  isStaff: StaffCheck,
): Promise<ReadonlySet<Scope>> {
  switch (credential.kind) {
    case "anonymous": {
      return new Set();
    }
    case "session": {
      const staff = await isStaff(credential.user.email);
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
      // A token outlives a change to staff: someone removed from staff holds nothing.
      const staff = await isStaff(credential.email);
      return new Set(staff ? tokenScopes(credential.scopes) : []);
    }
    case "cli-token": {
      // The person's own staff scopes, while they are staff: no more than their browser session's.
      return new Set((await isStaff(credential.email)) ? ADMIN_SCOPES : []);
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
  /** Who a caller without a session acts as (a command-line sign-in, the signed CLI, a token). */
  actingAs?: string | null;
}

export async function meOf(credential: Credential, isStaff: StaffCheck): Promise<Me> {
  const scopes = [...(await effectiveScopes(credential, isStaff))];
  if (credential.kind !== "session") {
    // Who a credential without a browser session acts as (the CLI's `whoami`): only those that
    // carry a person's address say it.
    const actingAs =
      credential.kind === "cli-token" ||
      credential.kind === "signed-cli" ||
      credential.kind === "user-token"
        ? credentialEmail(credential)
        : null;
    return {
      signedIn: false,
      isAdmin: false,
      user: null,
      scopes,
      ...(actingAs ? { actingAs } : null),
    };
  }
  return {
    signedIn: true,
    isAdmin: await isStaff(credential.user.email),
    user: credential.user,
    scopes,
  };
}
