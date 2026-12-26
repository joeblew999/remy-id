// Cloudflare Access in front of Remy ID's Admin (plans/admin-access.md): what it covers, what each
// target's Access pieces are named, and the check the Worker runs on a covered request.
//
// One list of covered paths, read by three places so they can't drift:
//   - the setup item (`bun run setup access`, cli/setup-access.ts): the Access application's
//     destinations on the target's host;
//   - the Access check (src/middleware/02.admin-access.ts): its Void `paths` (written there as
//     literals, because Void reads them without running the file; a test compares the two);
//   - tests/admin-access.test.ts: every staff procedure (scope holder `admin`) sits under a covered
//     prefix, and no account or public one does.
//
// The check follows Void's own rules for Access tokens (void/auth/cloudflare-access, whose verifier
// is internal and refuses service tokens, which carry no email): RS256 with the team's keys from
// `<team>/cdn-cgi/access/certs` (cached per isolate), `iss` the team domain, `aud` the target's
// application tag, `exp`/`iat` within 30 seconds, `type: "app"`. Nothing unsigned is trusted:
// never Cf-Access-Authenticated-User-Email, never the CF_Authorization cookie.
//
// It is off until the target is set up: while the Worker has no ACCESS_TEAM_DOMAIN and ACCESS_AUD,
// every request passes, so nothing locks staff out before Access is in front of them. The setup
// item puts those values on the Worker last, and its remove takes them off first.
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import { z } from "zod";
import type { DeployTarget } from "../setup/deploy-targets";

/** The contract's staff routers (`/api/rpc/<router>/…`): every procedure under them is staff-only. */
export const STAFF_RPC_ROUTERS = ["clients", "users", "audit", "keys", "apps", "setup"] as const;

/**
 * What Access covers, as path prefixes (each covers itself and everything below it): the Admin
 * pages and the staff procedures. `setup.status` sits under `/api/rpc/setup` although anyone may
 * call it; over /api/rpc it then needs a staff session or the CLI's service token, and MCP's
 * `setup_status` tool (outside Access) is unaffected.
 */
export const ADMIN_ACCESS_PREFIXES = [
  "/admin",
  ...STAFF_RPC_ROUTERS.map((router) => `/api/rpc/${router}` as const),
] as const;

/** The middleware's Void `paths` for the prefixes (`/x/**` covers `/x` and below). */
export function adminAccessMiddlewarePaths(): Array<string> {
  return ADMIN_ACCESS_PREFIXES.map((prefix) => `${prefix}/**`);
}

/** The Access application's destinations on the target's host (a path covers its subpaths). */
export function adminAccessDestinations(
  target: DeployTarget,
): Array<{ type: "public"; uri: string }> {
  return ADMIN_ACCESS_PREFIXES.map((prefix) => ({
    type: "public",
    uri: `${target.host}${prefix}`,
  }));
}

/** The target's Access pieces, by the naming convention (src/lib/deploy-targets.ts). */
export function adminAccessNames(target: DeployTarget) {
  return {
    /** The self-hosted Access application on the target's host. */
    application: `${target.worker} staff`,
    /** Allow: the target's ADMIN_EMAILS, signing in with the one-time PIN. */
    staffPolicy: `${target.worker} staff`,
    /** Service Auth: the CLI's service token. */
    cliPolicy: `${target.worker} cli`,
    /** The Admin and Setup CLIs' service token. */
    serviceToken: `${target.worker}-cli`,
  };
}

/**
 * The Worker values, in the order the setup item puts them: ACCESS_AUD last, because the check
 * starts once it and ACCESS_TEAM_DOMAIN are both there. The remove deletes them in reverse.
 */
export const ACCESS_WORKER_NAMES = [
  "ACCESS_CLI_CLIENT_ID",
  "ACCESS_TEAM_DOMAIN",
  "ACCESS_AUD",
] as const;
/**
 * The service token in the target's vault folder: the names Void also reads for deploy readiness
 * checks behind Access (docs/integrations/cloudflare.md, "Cloudflare Access").
 */
export const ACCESS_VAULT_NAMES = ["CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"] as const;
/** The headers a service token travels in. */
export const SERVICE_TOKEN_HEADERS = {
  id: "CF-Access-Client-Id",
  secret: "CF-Access-Client-Secret",
} as const;

/** How long a staff member's Access sign-in lasts (D7). */
export const ACCESS_SESSION_DURATION = "24h";
/** How long the CLI's service token lasts (D8): one year. */
export const SERVICE_TOKEN_DURATION = "8760h";
/** `bun run doctor` warns this long before the service token ends; `bun run setup access` renews it. */
export const SERVICE_TOKEN_WARN_DAYS = 30;

/** The header Access sends its signed token in. */
export const ACCESS_JWT_HEADER = "cf-access-jwt-assertion";

/** What the check answers, in Remy ID's words (staff text: English, AGENTS.md "Wording"). */
export const ACCESS_REFUSALS = {
  missing:
    "Remy ID's staff pages are reached through Cloudflare Access. Please open the page again to sign in.",
  invalid:
    "Your Cloudflare Access sign-in has ended or could not be verified. Please open the page again to sign in.",
  notStaff:
    "This email is not on Remy ID's staff list. Please sign in to Cloudflare Access with a staff email.",
  otherSession:
    "You are signed in to Cloudflare Access and to Remy ID with different emails. Please use the same staff email for both.",
  wrongToken:
    "This service token is not the one this Remy ID expects. Run `bun run setup access` to set it up again.",
  unavailable: "We couldn't check your Cloudflare Access sign-in. Please try again in a minute.",
} as const;
export type AccessRefusal = keyof typeof ACCESS_REFUSALS;

/** The Worker's Access values, as configured. */
export interface AccessConfig {
  /** The team domain as an origin: the tokens' exact `iss` and where its keys live. */
  readonly teamDomain: string;
  /** The Access application's audience (AUD) tag. */
  readonly audience: string;
  /** The CLI's service token client id, or null when the Worker doesn't have it. */
  readonly cliClientId: string | null;
}

/** Off (not set up: everything passes), broken (refuse, it can't be checked), or on. */
export type AccessSwitch =
  | { readonly kind: "off" }
  | { readonly kind: "broken"; readonly reason: string }
  | { readonly kind: "on"; readonly config: AccessConfig };

/** The Worker values the check reads. */
export interface AccessEnv {
  readonly ACCESS_TEAM_DOMAIN?: string;
  readonly ACCESS_AUD?: string;
  readonly ACCESS_CLI_CLIENT_ID?: string;
}

/**
 * The team domain as an https origin (`https://<team>.cloudflareaccess.com`), or null for
 * anything that can't be a token issuer (another scheme, a path, credentials). A bare host gets
 * `https://`; http only for loopback.
 */
export function normalizeTeamDomain(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const withScheme = /^[a-z][a-z\d+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (!URL.canParse(withScheme)) {
    return null;
  }
  const url = new URL(withScheme);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const ok =
    (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "" &&
    !/[?#]$/.test(trimmed);
  return ok ? url.origin : null;
}

/** Whether the check runs: only once ACCESS_TEAM_DOMAIN and ACCESS_AUD are both on the Worker. */
export function accessSwitch(env: AccessEnv): AccessSwitch {
  const team = env.ACCESS_TEAM_DOMAIN?.trim() ?? "";
  const audience = env.ACCESS_AUD?.trim() ?? "";
  if (!team || !audience) {
    return { kind: "off" };
  }
  const teamDomain = normalizeTeamDomain(team);
  if (!teamDomain) {
    return { kind: "broken", reason: "ACCESS_TEAM_DOMAIN is not an https origin" };
  }
  return {
    kind: "on",
    config: { teamDomain, audience, cliClientId: env.ACCESS_CLI_CLIENT_ID?.trim() || null },
  };
}

/** Access tokens are a few kilobytes; anything far larger isn't one. */
const MAX_TOKEN_LENGTH = 32_768;
/** Clock skew allowed between Access and the Worker, for `iat`, `nbf` and `exp`. */
const MAX_SKEW_SECONDS = 30;
/** How long to wait for the team's keys before answering 503. */
const CERTS_TIMEOUT_MS = 2500;
/** The certs endpoint's own `Cache-Control: max-age=14400`. */
const CERTS_MAX_AGE_MS = 14_400_000;

/** jose's errors that mean the token itself is wrong; anything else means it couldn't be checked. */
const INVALID_TOKEN_CODES = new Set([
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWT_EXPIRED",
  "ERR_JWT_INVALID",
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_NOT_SUPPORTED",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
]);

const certsByTeam = new Map<string, JWTVerifyGetKey>();

/** The team's signing keys, one key set per team per isolate (jose refetches for a new `kid`). */
export function accessCerts(teamDomain: string): JWTVerifyGetKey {
  let keys = certsByTeam.get(teamDomain);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`), {
      timeoutDuration: CERTS_TIMEOUT_MS,
      cacheMaxAge: CERTS_MAX_AGE_MS,
    });
    certsByTeam.set(teamDomain, keys);
  }
  return keys;
}

export type AccessVerdict =
  | { readonly ok: true; readonly via: "staff"; readonly email: string }
  | { readonly ok: true; readonly via: "cli" }
  | {
      readonly ok: false;
      readonly status: 403 | 503;
      readonly refusal: AccessRefusal;
      readonly message: string;
    };

function refuse(refusal: AccessRefusal, status: 403 | 503 = 403): AccessVerdict {
  return { ok: false, status, refusal, message: ACCESS_REFUSALS[refusal] };
}

/** The claims the check reads, once the signature, issuer, audience and times are verified. */
const AccessClaimsSchema = z.object({
  type: z.unknown().optional(),
  iat: z.unknown().optional(),
  email: z.unknown().optional(),
  common_name: z.unknown().optional(),
});

/** A non-empty string claim, or null. */
function claim(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export interface AccessCheckInput {
  readonly headers: Headers;
  readonly config: AccessConfig;
  /** The team's keys: accessCerts(teamDomain) on the Worker, a local key set in tests. */
  readonly keys: JWTVerifyGetKey;
  /**
   * The one staff check (src/lib/staff.ts isStaff, bound to the request's env), handed in so this
   * module loads no database code (the CLI imports it).
   */
  readonly isStaff: (email: string) => Promise<boolean>;
  /** The Remy ID session's email on this request, if there is one. */
  readonly sessionEmail: string | null;
  readonly now?: Date;
}

/**
 * The Access check on one covered request. A person's token (it carries `email`) must name a
 * staff email (ADMIN_EMAILS) and, when the request also carries a Remy ID session, that session's
 * email. A service token's (no email, `common_name` = its client id) must be the target's CLI
 * token (ACCESS_CLI_CLIENT_ID). The contract's scope check still runs after this, unchanged.
 */
export async function checkAccess(input: AccessCheckInput): Promise<AccessVerdict> {
  const token = input.headers.get(ACCESS_JWT_HEADER)?.trim() ?? "";
  if (!token) {
    return refuse("missing");
  }
  if (token.length > MAX_TOKEN_LENGTH) {
    return refuse("invalid");
  }
  const now = input.now ?? new Date();
  let verified: Awaited<ReturnType<typeof jwtVerify>>;
  try {
    verified = await jwtVerify(token, input.keys, {
      issuer: input.config.teamDomain,
      audience: input.config.audience,
      algorithms: ["RS256"],
      requiredClaims: ["iss", "aud", "exp", "iat", "type"],
      clockTolerance: MAX_SKEW_SECONDS,
      currentDate: now,
    });
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
    return typeof code === "string" && INVALID_TOKEN_CODES.has(code)
      ? refuse("invalid")
      : refuse("unavailable", 503);
  }
  const payload = AccessClaimsSchema.parse(verified.payload);
  const issuedAt = payload.iat;
  if (
    payload.type !== "app" ||
    typeof issuedAt !== "number" ||
    issuedAt > now.getTime() / 1000 + MAX_SKEW_SECONDS
  ) {
    return refuse("invalid");
  }
  const email = claim(payload.email)?.toLowerCase() ?? null;
  if (email) {
    if (!(await input.isStaff(email))) {
      return refuse("notStaff");
    }
    if (input.sessionEmail && input.sessionEmail.trim().toLowerCase() !== email) {
      return refuse("otherSession");
    }
    return { ok: true, via: "staff", email };
  }
  const commonName = claim(payload.common_name);
  if (commonName) {
    return input.config.cliClientId && commonName === input.config.cliClientId
      ? { ok: true, via: "cli" }
      : refuse("wrongToken");
  }
  return refuse("invalid");
}
