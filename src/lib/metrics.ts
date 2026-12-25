// Sign-in, token and staff-change counts in Cloudflare Analytics Engine (Void's
// guide/analytics-engine.md): no D1 row, no waiting (writeDataPoint returns at once), kept three
// months. Recorded by src/auth.ts's hooks (sign-ins, code sends, tokens, refusals), the audit door
// in src/app/rpc.ts (staff changes) and src/middleware/00.auth-metrics.ts (every /api/auth request:
// route, HTTP status, latency, rate-limit refusals). The audit log stays the forensic record; this
// is for rates and dashboards. How to query it: plans/metrics-and-keys.md.
//
// Counts and labels only, never personal data: no email address, user or session id, IP or user
// agent. A label that doesn't look like one (an `@`, spaces, odd characters, too long) is written
// as "other". The OAuth client id is an app's public id (it is in every authorize URL); the country
// is Cloudflare's two-letter code.
//
// A data point's values have no names, so their order is fixed (METRIC_COLUMNS) and never changes:
// add new values at the end. Without the binding (dev, tests that don't add one, a dataset not
// deployed yet) nothing is written, and a write that fails is dropped: metrics never break sign-in.
import { isAPIError } from "better-auth/api";
import { env } from "void/env";
import { z } from "zod";

/** void.config.ts `cloudflare.analytics_engine_datasets`. */
export const METRICS_BINDING = "AUTH_EVENTS";
export const METRICS_DATASET = "remy_id_auth";

export type MetricEvent =
  /** A sign-in finished (email code, Google, Apple, a passkey). kind = method. */
  | "sign_in"
  /** A sign-in code was asked for. kind = "email" or "test" (the published test code). */
  | "code_send"
  /** /oauth2/token answered. kind = grant type. */
  | "token"
  /** A gate turned someone away. kind = the gate (disabled, staff_only, turnstile, …). */
  | "refused"
  /** A staff change through the audit door. kind = the procedure ("keys.revoke"). */
  | "admin_change"
  /** Any /api/auth request. kind = the route; status and latency set. */
  | "http";

export type MetricOutcome = "success" | "failure" | "refused";

export interface Metric {
  event: MetricEvent;
  kind: string;
  outcome: MetricOutcome;
  /** A short code: invalid_grant, invalid_code, TURNSTILE_FAILED, NOT_FOUND, rate_limit, 500… */
  reason?: string | null;
  /** The app's public OAuth client id. */
  client?: string | null;
  latencyMs?: number | null;
  status?: number | null;
}

/**
 * Where each value goes, for the SQL API (`SELECT blob2 AS kind, SUM(_sample_interval) …`).
 * index1 is the event: Analytics Engine samples per index value, so each event keeps its own rate.
 */
export const METRIC_COLUMNS = {
  index1: "event",
  blob1: "event",
  blob2: "kind",
  blob3: "outcome",
  blob4: "reason",
  blob5: "client",
  blob6: "country",
  double1: "latency_ms",
  double2: "http_status",
} as const;

/** The part of Analytics Engine's binding this writes through. */
interface Dataset {
  writeDataPoint(point: {
    indexes: Array<string>;
    blobs: Array<string>;
    doubles: Array<number>;
  }): void;
}

function isDataset(value: unknown): value is Dataset {
  return (
    typeof value === "object" &&
    value !== null &&
    "writeDataPoint" in value &&
    typeof value.writeDataPoint === "function"
  );
}

function dataset(): Dataset | null {
  try {
    const binding: unknown = METRICS_BINDING in env ? env[METRICS_BINDING] : undefined;
    return isDataset(binding) ? binding : null;
  } catch {
    // Outside a request or a job there is no env to read.
    return null;
  }
}

const LABEL = /^[A-Za-z0-9._:/-]{1,64}$/;

/** A label as written: itself when it looks like one, else "other" ("" when absent). */
export function metricLabel(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") {
    return "";
  }
  return LABEL.test(value) && !value.includes("@") ? value : "other";
}

/** `request.cf.country`, else Cloudflare's `cf-ipcountry` header: two letters, else "". */
function countryOf(source: Request | Headers | null | undefined): string {
  if (!source) {
    return "";
  }
  let raw: unknown = null;
  if ("headers" in source) {
    const cf: unknown = "cf" in source ? source.cf : undefined;
    raw = typeof cf === "object" && cf !== null && "country" in cf ? cf.country : null;
  }
  const headers = "headers" in source ? source.headers : source;
  const country = typeof raw === "string" ? raw : headers.get("cf-ipcountry");
  return country && /^[A-Z0-9]{2}$/.test(country) ? country : "";
}

function finite(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Writes one data point (not awaited, never throws). */
export function recordMetric(metric: Metric, source?: Request | Headers | null): void {
  const target = dataset();
  if (!target) {
    return;
  }
  try {
    target.writeDataPoint({
      indexes: [metric.event],
      blobs: [
        metric.event,
        metricLabel(metric.kind),
        metric.outcome,
        metricLabel(metric.reason),
        metricLabel(metric.client),
        countryOf(source),
      ],
      doubles: [Math.max(0, Math.round(finite(metric.latencyMs))), finite(metric.status)],
    });
  } catch {
    // Dropped: a metric must never fail the request.
  }
}

// ---------------------------------------------------------------------------------------------
// Reading Better Auth's requests and answers (src/auth.ts's hooks)
// ---------------------------------------------------------------------------------------------

/** A field that is a non-empty string, else absent (a wrong type never fails the whole read). */
const textField = z.string().trim().min(1).optional().catch(undefined);

/** The fields metrics read of an OAuth request or an error body; anything else is ignored. */
const OAuthFieldsSchema = z.object({
  client_id: textField,
  grant_type: textField,
  error: textField,
  code: textField,
});

type OAuthField = keyof z.infer<typeof OAuthFieldsSchema>;

function field(source: unknown, name: OAuthField): string | null {
  const parsed = OAuthFieldsSchema.safeParse(source);
  return (parsed.success ? parsed.data[name] : undefined) ?? null;
}

/** The client id of an OAuth request: `client_id` in the body or query, else HTTP Basic auth. */
export function oauthClientOf(request: {
  body?: unknown;
  query?: unknown;
  headers?: Headers | null;
}): string | null {
  const named = field(request.body, "client_id") ?? field(request.query, "client_id");
  if (named) {
    return named;
  }
  const basic = request.headers?.get("authorization")?.match(/^Basic\s+(.+)$/i)?.[1];
  if (!basic) {
    return null;
  }
  try {
    const decoded = atob(basic);
    const at = decoded.indexOf(":");
    return at > 0 ? decodeURIComponent(decoded.slice(0, at)) : null;
  } catch {
    return null;
  }
}

/** The grant type of a token request, short: authorization_code, refresh_token, token_exchange… */
export function grantKindOf(body: unknown): string {
  const grant = field(body, "grant_type");
  if (!grant) {
    return "none";
  }
  return grant.startsWith("urn:ietf:params:oauth:grant-type:")
    ? grant.slice("urn:ietf:params:oauth:grant-type:".length).replaceAll("-", "_")
    : grant;
}

/** Why an endpoint refused: an OAuth `error`, Better Auth's `code`, else the HTTP status. */
export function reasonOf(returned: unknown): string | null {
  if (isAPIError(returned)) {
    // Better Auth throws its redirects (a gate sending the browser to an error page).
    if (returned.statusCode >= 300 && returned.statusCode < 400) {
      return "redirect";
    }
    const body: unknown = returned.body;
    return field(body, "error") ?? field(body, "code") ?? String(returned.statusCode);
  }
  if (typeof returned === "object" && returned !== null && "status" in returned) {
    const status: unknown = returned.status;
    return typeof status === "number" && status >= 400 ? String(status) : null;
  }
  return null;
}

/**
 * Runs one of the gates src/auth.ts's hooks.before runs on /oauth2/authorize and /oauth2/token,
 * and counts a refusal when it turns the request away (a redirect or answer it returns, or the
 * error it throws). The outcome is the gate's, unchanged.
 */
export async function countRefusal<T>(
  gate: string,
  request: { body?: unknown; query?: unknown; headers?: Headers | null },
  run: () => T | Promise<T>,
): Promise<T> {
  const refused = (reason: string | null) =>
    recordMetric(
      {
        event: "refused",
        kind: gate,
        outcome: "refused",
        reason,
        client: oauthClientOf(request),
      },
      request.headers ?? null,
    );
  try {
    const result = await run();
    if (result) {
      refused("redirect");
    }
    return result;
  } catch (error) {
    refused(reasonOf(error));
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// /api/auth routes (src/middleware/00.auth-metrics.ts)
// ---------------------------------------------------------------------------------------------

/** Better Auth's routes worth telling apart; anything else is "other" (no free text in labels). */
const AUTH_ROUTES = new Set([
  "/oauth2/authorize",
  "/oauth2/token",
  "/oauth2/userinfo",
  "/oauth2/introspect",
  "/oauth2/revoke",
  "/oauth2/consent",
  "/oauth2/continue",
  "/oauth2/end-session",
  "/oauth2/register",
  "/jwks",
  "/email-otp/send-verification-otp",
  "/sign-in/email-otp",
  "/sign-in/social",
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/generate-authenticate-options",
  "/passkey/verify-authentication",
  "/get-session",
  "/sign-out",
  "/apple/notifications",
]);

/** The route label of an /api/auth path ("/api/auth/oauth2/token" → "/oauth2/token"). */
export function authRouteOf(pathname: string): string {
  const path = pathname.replace(/^\/api\/auth/, "").replace(/\/+$/, "") || "/";
  if (AUTH_ROUTES.has(path)) {
    return path;
  }
  const callback = /^\/callback\/([a-z0-9-]{1,32})$/.exec(path);
  return callback ? `/callback/${callback[1]}` : "other";
}

/** One /api/auth answer: its route, status and time; a 429 is a rate-limit refusal. */
export function recordAuthRequest(request: Request, status: number, latencyMs: number): void {
  const outcome: MetricOutcome = status === 429 ? "refused" : status >= 400 ? "failure" : "success";
  recordMetric(
    {
      event: "http",
      kind: authRouteOf(new URL(request.url).pathname),
      outcome,
      reason: status === 429 ? "rate_limit" : status >= 400 ? String(status) : null,
      latencyMs,
      status,
    },
    request,
  );
}
