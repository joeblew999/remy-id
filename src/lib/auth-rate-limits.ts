// Rate limits on /api/auth/* (src/middleware/00.auth-rate-limit.ts), counted by Cloudflare's rate
// limiter through Void's `cloudflare.ratelimits` (guide/rate-limiting.md), never in D1.
//
// Why not Better Auth's own limiter (measured on local D1 with 1M people, `bun run scale:measure`):
// with `storage: "database"` every /api/auth request read and wrote a rateLimit row on the D1
// primary (for get-session, authorize, token and userinfo the only write), and each window reset
// ran `DELETE FROM rateLimit WHERE lastRequest < ?` over the whole table. Its keys are also wrong at
// scale: it counts per IP, but an app's backend sends every user's token requests from one IP, and
// carrier NAT puts thousands of phones behind one address.
//
// So each limit has the key that names who is asking:
// - token, introspection, revocation: the OAuth client (an app backend serves all its users);
// - userinfo: the access token (a hash of it);
// - sending a sign-in code: the email address, so nobody can flood one inbox
//   (Turnstile also guards every send on production); checking a code: the address too;
// - dynamic client registration: the IP (unauthenticated, and it creates rows);
// - everything else from a browser: the IP, only as a loose outer bound.
// Apple's server-to-server notices are signed and rare, so they have no limit.
//
// Cloudflare counts per location and approximately. Counting across locations (`scope: "global"`) is
// refused on this account ("global scope for ratelimit bindings not allowed", code 10023, 2026-12-24),
// so the per-address limits are per location: each code still allows only 3 tries, and Turnstile
// guards every send on production. The limits here are generous backstops, not exact quotas. A missing binding (a test env without them)
// lets the request through.
import { APPLE_NOTIFICATIONS_PATH } from "./apple-notifications-path";

/** One Cloudflare rate limiter, as void.config.ts `cloudflare.ratelimits` declares it. */
export interface AuthLimiter {
  readonly name: string;
  readonly namespace_id: string;
  readonly simple: { readonly limit: number; readonly period: 10 | 60 };
}

/**
 * Every limiter, keyed by its role. void.config.ts declares the same list (tests/auth-rate-limits
 * fails on drift). Changing a `namespace_id` starts its counts again.
 */
export const AUTH_LIMITERS = {
  /** Any browser request to /api/auth, per IP: a loose outer bound (carrier NAT shares IPs). */
  ip: { name: "AUTH_IP_LIMITER", namespace_id: "1001", simple: { limit: 1000, period: 60 } },
  /** Sign-in codes sent to one address (per Cloudflare location). */
  codeSendEmail: {
    name: "AUTH_CODE_SEND_EMAIL_LIMITER",
    namespace_id: "1002",
    simple: { limit: 3, period: 60 },
  },
  /** Sign-in codes asked for from one IP, to any address. */
  codeSendIp: {
    name: "AUTH_CODE_SEND_IP_LIMITER",
    namespace_id: "1003",
    simple: { limit: 60, period: 60 },
  },
  /** Sign-in code checks for one address, per location (each code also allows only 3 tries). */
  codeCheckEmail: {
    name: "AUTH_CODE_CHECK_EMAIL_LIMITER",
    namespace_id: "1004",
    simple: { limit: 10, period: 60 },
  },
  /** Token, introspection and revocation requests per OAuth client (per endpoint). */
  client: {
    name: "OAUTH_CLIENT_LIMITER",
    namespace_id: "1005",
    simple: { limit: 10_000, period: 60 },
  },
  /** userinfo calls per access token. */
  bearer: {
    name: "OAUTH_BEARER_LIMITER",
    namespace_id: "1006",
    simple: { limit: 300, period: 60 },
  },
  /** Dynamic client registrations per IP. */
  register: {
    name: "OAUTH_REGISTER_LIMITER",
    namespace_id: "1007",
    simple: { limit: 5, period: 60 },
  },
  /**
   * `/health?deep=1` per IP (src/routes/health.ts), not under /api/auth: each call reads D1 and KV,
   * so a monitor every few seconds is fine and a flood is not. Plain /health has no limit.
   */
  healthDeep: {
    name: "HEALTH_DEEP_LIMITER",
    namespace_id: "1008",
    simple: { limit: 10, period: 60 },
  },
} as const satisfies Record<string, AuthLimiter>;

export type AuthLimiterRole = keyof typeof AUTH_LIMITERS;

/** One count a request adds to: the limiter and the key it counts under. */
export interface AuthLimitCheck {
  readonly role: AuthLimiterRole;
  readonly key: string;
}

/** Better Auth's base path: the limits match the path below it. */
const AUTH_BASE = "/api/auth";
/** Bodies larger than this are not read for a key (they fall back to the IP). */
const MAX_BODY_BYTES = 64 * 1024;

const CLIENT_ENDPOINTS = new Map([
  ["/oauth2/token", "token"],
  ["/oauth2/introspect", "introspect"],
  ["/oauth2/revoke", "revoke"],
]);
const CODE_CHECK_PATHS = new Set([
  "/sign-in/email-otp",
  "/email-otp/check-verification-otp",
  "/email-otp/verify-email",
]);
const CODE_SEND_PATH = "/email-otp/send-verification-otp";
const UNLIMITED_PATHS = new Set([APPLE_NOTIFICATIONS_PATH]);

/** The caller's IP as Cloudflare reports it (the same header the audit log reads). */
export function requestIp(headers: Headers): string {
  return (
    headers.get("cf-connecting-ip")?.trim() ||
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

function decodeBase64(value: string): string | null {
  try {
    return atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    return null;
  }
}

/** The client id in `Authorization: Basic` (RFC 6749 §2.3.1: form-encoded, then base64). */
function basicClientId(authorization: string | null): string | null {
  const match = authorization?.match(/^basic\s+(\S+)$/i);
  const decoded = match?.[1] ? decodeBase64(match[1]) : null;
  if (!decoded) {
    return null;
  }
  const colon = decoded.indexOf(":");
  const raw = colon === -1 ? decoded : decoded.slice(0, colon);
  try {
    return decodeURIComponent(raw.replaceAll("+", " ")) || null;
  } catch {
    return null;
  }
}

/** `sub` of a client assertion JWT (private_key_jwt), unverified: only a counting key. */
function assertionSubject(assertion: string | null): string | null {
  const payload = assertion?.split(".")[1];
  const json = payload ? decodeBase64(payload) : null;
  if (!json) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" &&
      parsed !== null &&
      "sub" in parsed &&
      typeof parsed.sub === "string"
      ? parsed.sub
      : null;
  } catch {
    return null;
  }
}

/** A request body's fields, from a form or a JSON object; empty when it is neither or too big. */
async function bodyFields(request: Request): Promise<Map<string, string>> {
  const fields = new Map<string, string>();
  if (request.method !== "POST") {
    return fields;
  }
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_BODY_BYTES)) {
    return fields;
  }
  const type = request.headers.get("content-type") ?? "";
  const text = await request
    .clone()
    .text()
    .catch(() => "");
  if (text.length > MAX_BODY_BYTES) {
    return fields;
  }
  if (type.includes("application/x-www-form-urlencoded")) {
    for (const [name, value] of new URLSearchParams(text)) {
      fields.set(name, value);
    }
  } else if (type.includes("application/json")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) {
        for (const [name, value] of Object.entries(parsed)) {
          if (typeof value === "string") {
            fields.set(name, value);
          }
        }
      }
    } catch {
      // Not JSON after all: no fields, so the IP is the key.
    }
  }
  return fields;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The counts a request to /api/auth/* adds to. Every key starts with what it names (`client:`,
 * `email:`, `ip:`, `token:`), so a request without a client id or address counts under its IP and
 * never shares a count with a real client or address.
 */
export async function authLimitChecks(request: Request): Promise<Array<AuthLimitCheck>> {
  const pathname = new URL(request.url).pathname;
  if (!pathname.startsWith(`${AUTH_BASE}/`)) {
    return [];
  }
  const path = pathname.slice(AUTH_BASE.length).replace(/\/+$/, "");
  const ip = `ip:${requestIp(request.headers)}`;
  if (UNLIMITED_PATHS.has(path)) {
    return [];
  }
  const endpoint = CLIENT_ENDPOINTS.get(path);
  if (endpoint) {
    const fields = await bodyFields(request);
    const clientId =
      basicClientId(request.headers.get("authorization")) ??
      fields.get("client_id") ??
      assertionSubject(fields.get("client_assertion") ?? null);
    return [{ role: "client", key: `${endpoint}:${clientId ? `client:${clientId}` : ip}` }];
  }
  if (path === "/oauth2/userinfo") {
    const bearer = request.headers.get("authorization")?.match(/^bearer\s+(\S+)$/i)?.[1];
    return [{ role: "bearer", key: bearer ? `token:${await sha256Hex(bearer)}` : ip }];
  }
  if (path === "/oauth2/register") {
    return [{ role: "register", key: ip }];
  }
  if (path === CODE_SEND_PATH || CODE_CHECK_PATHS.has(path)) {
    const email = (await bodyFields(request)).get("email")?.trim().toLowerCase();
    const byAddress = email ? `email:${email}` : ip;
    return path === CODE_SEND_PATH
      ? [
          { role: "codeSendEmail", key: byAddress },
          { role: "codeSendIp", key: ip },
          { role: "ip", key: ip },
        ]
      : [
          { role: "codeCheckEmail", key: byAddress },
          { role: "ip", key: ip },
        ];
  }
  return [{ role: "ip", key: ip }];
}

/** Cloudflare's rate limiter binding, as far as this file uses it. */
export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export type AuthLimiterName = (typeof AUTH_LIMITERS)[AuthLimiterRole]["name"];

/** The Worker env as far as the limits read it; a test env may have none of the bindings. */
export type AuthLimiterEnv = { readonly [Name in AuthLimiterName]?: RateLimiterBinding };

/**
 * Adds the request's counts; the longest period of a refused limit, in seconds, or null when every
 * count is within its limit (or its binding is missing).
 */
export async function refusedFor(
  env: AuthLimiterEnv,
  checks: ReadonlyArray<AuthLimitCheck>,
): Promise<number | null> {
  const outcomes = await Promise.all(
    checks.map(async ({ role, key }): Promise<number | null> => {
      const limiter = AUTH_LIMITERS[role];
      const binding = env[limiter.name];
      if (!binding) {
        return null;
      }
      const { success } = await binding.limit({ key });
      return success ? null : limiter.simple.period;
    }),
  );
  const refused = outcomes.filter((period): period is number => period !== null);
  return refused.length > 0 ? Math.max(...refused) : null;
}

/** Better Auth's own 429, so the sign-in page and apps see what they saw before. */
export function tooManyRequests(retryAfterSeconds: number): Response {
  return new Response(JSON.stringify({ message: "Too many requests. Please try again later." }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(retryAfterSeconds),
      "X-Retry-After": String(retryAfterSeconds),
      "Cache-Control": "no-store",
    },
  });
}
