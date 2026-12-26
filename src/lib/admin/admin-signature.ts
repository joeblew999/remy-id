// Signed CLI requests to /api/rpc: the terminal's way in, for the same admin procedures the Web
// and MCP use. The CLI signs `<ts>.<METHOD> <path>.<body>` with BETTER_AUTH_SECRET (from fnox /
// NodeWarden); the Worker checks it and acts as the first ADMIN_EMAILS entry. Holding
// BETTER_AUTH_SECRET already means full control of Remy ID (it signs every session), so this
// grants nothing new. The method and path are signed so one signature can't be replayed against
// another procedure, and the timestamp must be within 5 minutes.
// Used by src/routes/api/rpc/[...path].ts (verify) and src/lib/rpc-client.ts (sign, CLI only).
// The older body-only signature on POST /api/clients (verifyLegacyBodySignature) is the REST face's.

export const ADMIN_TS_HEADER = "x-remy-admin-ts";
export const ADMIN_SIG_HEADER = "x-remy-admin-sig";
export const ADMIN_SIG_MAX_SKEW_MS = 5 * 60 * 1000;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const b64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const out = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function signedPayload(
  ts: string,
  method: string,
  path: string,
  body: string,
): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(`${ts}.${method.toUpperCase()} ${path}.${body}`);
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
}

async function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

/** Headers for one signed request (CLI side). `path` is the URL pathname, e.g. /api/rpc/setup/remove. */
export async function signAdminRequest(
  secret: string,
  method: string,
  path: string,
  body: string,
  now: number = Date.now(),
): Promise<Record<string, string>> {
  const ts = String(now);
  const sig = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret, "sign"),
    signedPayload(ts, method, path, body),
  );
  return { [ADMIN_TS_HEADER]: ts, [ADMIN_SIG_HEADER]: toBase64Url(new Uint8Array(sig)) };
}

export type AdminSignatureCheck =
  | { ok: true }
  | { ok: false; reason: "missing_headers" | "missing_secret" | "clock_skew" | "bad_signature" };

/** True when the request carries signature headers at all (then it must verify). */
export function hasAdminSignature(headers: Headers): boolean {
  return headers.has(ADMIN_TS_HEADER) || headers.has(ADMIN_SIG_HEADER);
}

/** Worker side: checks the signature over method, pathname and the raw body. */
export async function verifyAdminRequest(
  secret: string,
  method: string,
  path: string,
  headers: Headers,
  body: string,
  now: number = Date.now(),
): Promise<AdminSignatureCheck> {
  const ts = headers.get(ADMIN_TS_HEADER);
  const sig = headers.get(ADMIN_SIG_HEADER);
  if (!ts || !sig) {
    return { ok: false, reason: "missing_headers" };
  }
  if (!secret) {
    return { ok: false, reason: "missing_secret" };
  }
  const when = Number(ts);
  if (!Number.isFinite(when) || Math.abs(now - when) > ADMIN_SIG_MAX_SKEW_MS) {
    return { ok: false, reason: "clock_skew" };
  }
  const sigBytes = fromBase64Url(sig);
  if (!sigBytes) {
    return { ok: false, reason: "bad_signature" };
  }
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret, "verify"),
    sigBytes,
    signedPayload(ts, method, path, body),
  );
  return valid ? { ok: true } : { ok: false, reason: "bad_signature" };
}

export type LegacySignatureCheck =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "missing_headers"
        | "missing_secret"
        | "clock_skew"
        | "bad_sig_encoding"
        | "signature_mismatch";
    };

/**
 * The historical signature `bun run register:client` and other Remy apps send on
 * POST /api/clients only: HMAC-SHA256 over `${ts}.${rawBody}` (no method or path), same headers.
 * Reasons are the ones that route always answered with. Used by the REST face
 * (src/app/rest-face.ts); it grants `clients:write` and nothing else (src/lib/access.ts).
 */
export async function verifyLegacyBodySignature(
  secret: string,
  headers: Headers,
  rawBody: string,
  now: number = Date.now(),
): Promise<LegacySignatureCheck> {
  const ts = headers.get(ADMIN_TS_HEADER);
  const sig = headers.get(ADMIN_SIG_HEADER);
  if (!ts || !sig) {
    return { ok: false, reason: "missing_headers" };
  }
  if (!secret) {
    return { ok: false, reason: "missing_secret" };
  }
  const when = Number(ts);
  if (!Number.isFinite(when) || Math.abs(now - when) > ADMIN_SIG_MAX_SKEW_MS) {
    return { ok: false, reason: "clock_skew" };
  }
  const sigBytes = fromBase64Url(sig);
  if (!sigBytes) {
    return { ok: false, reason: "bad_sig_encoding" };
  }
  const payload = new TextEncoder().encode(`${ts}.${rawBody}`);
  const bytes = new Uint8Array(new ArrayBuffer(payload.length));
  bytes.set(payload);
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret, "verify"),
    sigBytes,
    bytes,
  );
  return valid ? { ok: true } : { ok: false, reason: "signature_mismatch" };
}
