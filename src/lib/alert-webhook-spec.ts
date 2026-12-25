// The alert webhook (plans/product.md stage 8): a second channel beside the staff alert email, for
// the health job's alerts (src/lib/health.ts). Everything both sides need lives here, with no
// database code, so the Worker (src/lib/alert-webhook.ts), the Setup CLI (`bun run setup alerts`,
// cli/setup-alerts.ts) and the tests read the same rules:
//
// - Two Worker secrets, kept in the secrets store like every terminal item: ALERT_WEBHOOK_URL (where
//   alerts go) and ALERT_WEBHOOK_SECRET (the HMAC key the receiver checks them with). The setup item
//   makes the secret; the person gives the URL (`--webhook <url>`).
// - The URL is https, or http on a loopback address (a receiver on the operator's own machine,
//   for a local dev server). Nothing else: an alert must not travel in the clear.
// - One POST per alert, JSON, with the same facts the staff email carries and nothing more: the
//   tripped checks with their counts, thresholds and advice, when, and which Remy ID. Never a
//   secret, an address, a person or a database id.
// - Signed: `X-Remy-ID-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` with
//   ALERT_WEBHOOK_SECRET. Each attempt is signed afresh (a new `t`), so a receiver can refuse old
//   ones (ALERT_SIGNATURE_TOLERANCE_SECONDS) and still accept a retry; `id` stays the same across
//   attempts, so a receiver can drop a repeat.
// - A failed attempt (no answer within ALERT_TIMEOUT_MS, or anything but a 2xx) is retried on the
//   `notices` queue after each ALERT_RETRY_DELAYS_S step; the last failure is audited.
import { z } from "zod";

/** The Worker secrets (and secrets store items) the item keeps: the URL first. */
export const ALERT_WEBHOOK_NAMES = ["ALERT_WEBHOOK_URL", "ALERT_WEBHOOK_SECRET"] as const;

/** The signature header (see above). */
export const ALERT_SIGNATURE_HEADER = "X-Remy-ID-Signature";
/** What the body is: `health.alert`, or `test` for the setup item's check. */
export const ALERT_EVENT_HEADER = "X-Remy-ID-Event";
/** The alert's id, the same on every attempt (the body's `id`). */
export const ALERT_DELIVERY_HEADER = "X-Remy-ID-Delivery";

/** How old a signature a receiver should still accept (the recommendation in the docs). */
export const ALERT_SIGNATURE_TOLERANCE_SECONDS = 300;
/** Per-attempt time limit for the receiver. */
export const ALERT_TIMEOUT_MS = 10_000;
/** Waits before each queued retry (after the first attempt): about 80 minutes in all. */
export const ALERT_RETRY_DELAYS_S = [60, 300, 900, 3600] as const;

/** The secrets this item makes start with this, so a person can tell one when they see it. */
export const ALERT_SECRET_PREFIX = "remyid_whsec_";

export const ALERT_EVENTS = ["health.alert", "test"] as const;
export type AlertEvent = (typeof ALERT_EVENTS)[number];

/** One tripped check, as the email describes it (src/lib/health-spec.ts). */
export const AlertCheckSchema = z.object({
  id: z.string(),
  label: z.string(),
  value: z.number(),
  unit: z.enum(["percent", "count"]),
  threshold: z.number(),
  detail: z.string(),
  advice: z.string(),
});

/** The JSON body of every alert. */
export const AlertPayloadSchema = z.object({
  type: z.enum(ALERT_EVENTS),
  /** A random id for this alert, the same on every attempt. */
  id: z.string(),
  service: z.literal("remy-id"),
  /** The Remy ID that sent it (its public address). */
  site: z.string(),
  version: z.string(),
  /** When the health job found the problem (ISO 8601). */
  at: z.string(),
  /** How far back the counts look, in minutes. */
  windowMinutes: z.number().int(),
  checks: z.array(AlertCheckSchema),
});

export type AlertCheck = z.infer<typeof AlertCheckSchema>;
export type AlertPayload = z.infer<typeof AlertPayloadSchema>;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Why `raw` can't be the webhook URL, or null when it can. */
export function alertWebhookUrlProblem(raw: string): string | null {
  const value = raw.trim();
  if (!value) {
    return "No webhook URL given.";
  }
  if (!URL.canParse(value)) {
    return `${value} is not a URL.`;
  }
  const url = new URL(value);
  if (url.protocol === "https:") {
    return null;
  }
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname.toLowerCase())) {
    return null;
  }
  return "The webhook URL must start with https:// (http:// only on this machine: localhost or 127.0.0.1).";
}

/** The URL's host, for messages and audit rows (never its path or query, which may carry a token). */
export function alertWebhookHost(raw: string): string {
  return URL.canParse(raw.trim()) ? new URL(raw.trim()).host : "the webhook";
}

/** A new signing secret: 32 random bytes, base64url, with ALERT_SECRET_PREFIX. */
export function newAlertSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const binary = String.fromCharCode(...bytes);
  return `${ALERT_SECRET_PREFIX}${btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

/** The signature header's value for `body`, signed at `unixSeconds`. */
export async function alertSignature(
  secret: string,
  body: string,
  unixSeconds: number,
): Promise<string> {
  return `t=${unixSeconds},v1=${await hmacHex(secret, `${unixSeconds}.${body}`)}`;
}

/** Compares two strings in time that depends only on their length. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a.codePointAt(i) ?? 0) ^ (b.codePointAt(i) ?? 0);
  }
  return diff === 0;
}

/**
 * What a receiver does with an alert (the docs show the same steps): the header parsed, the time
 * within the tolerance, the HMAC of `<t>.<body>` equal. True only when all three hold.
 */
export async function verifyAlertSignature(
  secret: string,
  header: string | null,
  body: string,
  nowSeconds: number,
  toleranceSeconds: number = ALERT_SIGNATURE_TOLERANCE_SECONDS,
): Promise<boolean> {
  const parts = new Map(
    (header ?? "").split(",").map((part) => {
      const at = part.indexOf("=");
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as const;
    }),
  );
  const t = Number(parts.get("t"));
  const v1 = parts.get("v1") ?? "";
  if (!Number.isInteger(t) || !v1 || Math.abs(nowSeconds - t) > toleranceSeconds) {
    return false;
  }
  return sameText(await hmacHex(secret, `${t}.${body}`), v1);
}

/** The request one attempt sends: headers signed now, the body as given. */
export async function alertRequest(
  payload: AlertPayload,
  secret: string,
  nowMs: number,
): Promise<{ headers: Record<string, string>; body: string }> {
  const body = JSON.stringify(payload);
  return {
    body,
    headers: {
      "content-type": "application/json",
      "user-agent": `Remy-ID-Alerts/${payload.version}`,
      [ALERT_EVENT_HEADER]: payload.type,
      [ALERT_DELIVERY_HEADER]: payload.id,
      [ALERT_SIGNATURE_HEADER]: await alertSignature(secret, body, Math.floor(nowMs / 1000)),
    },
  };
}

/** One attempt's outcome. */
export type AlertAttempt =
  | { ok: true; status: number }
  | { ok: false; status: number | null; error: string };

/** Keeps printable characters only, at most `max` of them (for logs and audit rows). */
function clip(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length >= max) {
      break;
    }
    const code = ch.codePointAt(0) ?? 0;
    out += code >= 0x20 && code !== 0x7f ? ch : " ";
  }
  return out.trim();
}

export type AlertFetch = (input: string, init: RequestInit) => Promise<Response>;

/** POSTs one alert, signed now; any 2xx is accepted. Never throws. */
export async function postAlert(
  config: { url: string; secret: string },
  payload: AlertPayload,
  options: { fetch?: AlertFetch; now?: number } = {},
): Promise<AlertAttempt> {
  const fetchImpl: AlertFetch = options.fetch ?? ((input, init) => fetch(input, init));
  try {
    const request = await alertRequest(payload, config.secret, options.now ?? Date.now());
    const res = await fetchImpl(config.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      redirect: "manual",
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, status: res.status };
    }
    return { ok: false, status: res.status, error: `HTTP ${res.status}` };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { ok: false, status: null, error: clip(message, 160) };
  }
}
