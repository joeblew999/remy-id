export interface D1PreparedResult<T = Record<string, unknown>> {
  results?: Array<T>;
}

export interface D1DatabaseLike {
  prepare(query: string): {
    bind(...values: Array<unknown>): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      all<T = Record<string, unknown>>(): Promise<D1PreparedResult<T>>;
      run(): Promise<unknown>;
    };
    all<T = Record<string, unknown>>(): Promise<D1PreparedResult<T>>;
  };
}

export interface RemyIdEnv {
  ADMIN_EMAILS?: string;
  BETTER_AUTH_SECRET?: string;
  DB?: D1DatabaseLike;
}

export async function readAdminEmails(fallbackEnv?: RemyIdEnv): Promise<Array<string>> {
  const raw = fallbackEnv?.ADMIN_EMAILS ?? "";
  return raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export async function isAdminEmail(
  email: string | null | undefined,
  fallbackEnv?: RemyIdEnv,
): Promise<boolean> {
  if (!email) {
    return false;
  }
  const allowlist = await readAdminEmails(fallbackEnv);
  return allowlist.includes(email.trim().toLowerCase());
}

export function safeParseStringArray(raw: unknown): Array<string> {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string");
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function deriveLaunchUrl(
  postLogoutRedirectUris: Array<string>,
  redirectUris: Array<string>,
): string | null {
  const first = postLogoutRedirectUris[0] ?? redirectUris[0];
  if (!first) {
    return null;
  }
  try {
    const parsed = new URL(first);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return `${parsed.origin}/`;
  } catch {
    return null;
  }
}

export type AppClientType = "web" | "native" | "service";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DISALLOWED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:"]);
const REVERSE_DNS_SCHEME_RE = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/;
const M2M_SCOPE_RE = /^[a-z][a-z0-9_:-]{1,63}$/;
const USER_ONLY_SCOPES = new Set(["openid", "profile", "email", "offline_access"]);

/**
 * RFC 8252 redirect URI validation (inspired by Authflared):
 * - Rejects fragments (#) and wildcards (*).
 * - Web (confidential) clients: https:// only (plus loopback http:// for local dev).
 * - Native (public PKCE) clients: also allows lowercase reverse-DNS schemes with a path and no host
 *   (e.g. `net.ubuntusoftware.remy:/oauth-callback`).
 */
export function validateRedirectUri(
  raw: string,
  applicationType: AppClientType,
): { ok: true; uri: string } | { ok: false; reason: string } {
  const uri = raw.trim();
  if (!uri) {
    return { ok: false, reason: "Redirect URI cannot be empty." };
  }
  if (uri.includes("#")) {
    return { ok: false, reason: `Redirect URI must not contain a fragment (#): ${uri}` };
  }
  if (uri.includes("*")) {
    return { ok: false, reason: `Redirect URI must not contain a wildcard (*): ${uri}` };
  }

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return { ok: false, reason: `Invalid redirect URI: ${uri}` };
  }

  const scheme = parsed.protocol.toLowerCase();
  if (DISALLOWED_SCHEMES.has(scheme)) {
    return { ok: false, reason: `Disallowed redirect URI scheme: ${scheme}` };
  }

  if (scheme === "https:") {
    return { ok: true, uri };
  }

  if (scheme === "http:") {
    if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return { ok: true, uri };
    }
    return {
      ok: false,
      reason: `http:// redirect URIs are only allowed for localhost/127.0.0.1: ${uri}`,
    };
  }

  // Private-use reverse-DNS scheme (RFC 8252 section 7.1): public/native PKCE clients only.
  if (applicationType !== "native") {
    return {
      ok: false,
      reason: `Custom scheme redirect URIs are only allowed on native (public PKCE) clients: ${uri}`,
    };
  }

  const rawScheme = uri.slice(0, uri.indexOf(":"));
  if (!REVERSE_DNS_SCHEME_RE.test(rawScheme)) {
    return {
      ok: false,
      reason: `Native redirect URI scheme must be a lowercase reverse-DNS name with at least 2 labels: ${uri}`,
    };
  }
  const afterScheme = uri.slice(rawScheme.length + 1);
  if (afterScheme.startsWith("//") || !afterScheme.startsWith("/")) {
    return {
      ok: false,
      reason: `Native redirect URI must use path form scheme:/path with no host: ${uri}`,
    };
  }

  return { ok: true, uri };
}

/**
 * Validates narrow machine-to-machine client_credentials scopes:
 * lowercase alphanumeric/colon/dash/underscore, no wildcards, no user OIDC scopes.
 */
export function validateClientCredentialsScopes(
  scopes: Array<string>,
): { ok: true; scopes: Array<string> } | { ok: false; reason: string } {
  const unique = [...new Set(scopes.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return { ok: false, reason: "Service clients must declare at least one narrow scope." };
  }
  for (const scope of unique) {
    if (USER_ONLY_SCOPES.has(scope)) {
      return {
        ok: false,
        reason: `User OIDC scope "${scope}" is not allowed on client_credentials clients.`,
      };
    }
    if (!M2M_SCOPE_RE.test(scope)) {
      return {
        ok: false,
        reason: `Invalid service scope "${scope}" (use lowercase letters, digits, :, _, -; no wildcards).`,
      };
    }
  }
  return { ok: true, scopes: unique };
}

/** Error messages shared by REST routes, oRPC procedures and the MCP door. */
export const ADMIN_MESSAGES = {
  signInRequired: "Sign in required",
  adminRequired: "Admin access required",
  invalidOrigin: "Invalid origin",
  invalidJson: "Invalid JSON",
  invalidPayload: "Invalid payload",
  dbUnavailable: "Database binding unavailable",
} as const;

export type AdminErrorStatus = 400 | 401 | 403 | 404 | 500;

/**
 * Domain error thrown by src/lib/{clients,users,keys,grants}.ts. REST routes turn it into
 * `Response.json({ error }, { status })`; oRPC procedures turn it into the matching ORPCError.
 */
export class AdminError extends Error {
  readonly adminStatus: AdminErrorStatus;

  constructor(adminStatus: AdminErrorStatus, message: string) {
    super(message);
    this.name = "AdminError";
    this.adminStatus = adminStatus;
  }
}

export function isAdminError(error: unknown): error is AdminError {
  return (
    typeof error === "object" &&
    error !== null &&
    "adminStatus" in error &&
    typeof error.adminStatus === "number"
  );
}

/** REST helper: AdminError → `{ error }` JSON with its status; anything else is rethrown. */
export function adminErrorResponse(error: unknown): Response {
  if (isAdminError(error)) {
    return Response.json({ error: error.message }, { status: error.adminStatus });
  }
  throw error;
}

/** Throws the shared 500 when the D1 binding is missing; returns the binding otherwise. */
export function requireDb(env: { DB?: D1DatabaseLike } | undefined): D1DatabaseLike {
  const db = env?.DB;
  if (!db) {
    throw new AdminError(500, ADMIN_MESSAGES.dbUnavailable);
  }
  return db;
}
