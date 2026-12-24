// Public answers kept in Workers KV (Void's guide/kv.md): the same for everyone, so a cached copy
// can't show one person another's data, and nothing on this list decides who gets in.
//
// - The OIDC discovery documents (/.well-known/openid-configuration and oauth-authorization-server),
//   per origin. Building one runs Better Auth's whole handler, rate limit included (a D1 write while
//   src/auth.ts keeps its limits in D1); every app's OIDC library fetches them on start. They change
//   only with a deploy, so the TTL is the only expiry: 5 minutes, the max-age the routes send.
// - Whether email codes are on, as the sign-in page shows it (public.config): one D1 read a minute
//   per location instead of one per sign-in page, so anonymous traffic to /sign-in never reaches D1.
//   setEmailOtpEnabled clears it; the 60-second TTL (KV's shortest) bounds the rest (KV deletes take
//   up to a minute to reach every location, and a read racing the write can put the old value back).
//   The gate that refuses the email-code endpoints still reads D1 every time, so the switch takes
//   effect at once there; the page may show the form for up to a minute, and the endpoint then says
//   codes are off.
//
// Never here: anything per person or that a gate decides on (a disabled identity, staff-only and
// test sign-in policy, grants, consents, tokens, revocations, a client's `disabled` flag), the app
// registry (the token-exchange grant pins bundle ids from it, and Apple's notices are checked against
// it), and the JWKS (Better Auth mints a signing key by itself when the newest one expires, with no
// hook to clear a copy: a cached JWKS without the new key would fail every app's token check).
//
// KV is a shortcut, never the source: a KV failure reads D1 (or builds the document) as before.
import { waitUntil } from "void";
import { kv } from "void/kv";

/** Discovery documents' lifetime in KV, in seconds (= the routes' public max-age). */
export const DISCOVERY_TTL_SECONDS = 300;
/** Lifetime of a cached setting, in seconds (KV's shortest); writes also clear it. */
export const SETTING_TTL_SECONDS = 60;

export type DiscoveryKind = "openid-configuration" | "oauth-authorization-server";

/** A discovery document as served: its HTTP status and JSON text. */
export interface DiscoveryDoc {
  status: number;
  body: string;
}

/** `discovery:<kind>:<origin>` → the document's JSON text (only 200s are kept). */
const discoveryDocs = kv.map<string>("discovery");
/** `setting:<key>` → a public setting's value. */
const publicSettings = kv.map<boolean>("setting");

/** The KV key of the email-codes switch (src/lib/settings.ts). */
export const EMAIL_OTP_CACHE_KEY = "email-otp-enabled";

async function readQuietly<T>(read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/** Writes after the response (waitUntil): a failed KV write only means the next request builds again. */
function writeLater(write: () => Promise<void>): void {
  waitUntil(write().catch(() => undefined));
}

/** The origin's discovery document from KV, else `build()` (kept when it answers 200). */
export async function cachedDiscovery(
  kind: DiscoveryKind,
  origin: string,
  build: () => Promise<DiscoveryDoc>,
): Promise<DiscoveryDoc> {
  const key = `${kind}:${origin}`;
  const hit = await readQuietly(() => discoveryDocs.get(key));
  if (typeof hit === "string") {
    return { status: 200, body: hit };
  }
  const doc = await build();
  if (doc.status === 200) {
    writeLater(() => discoveryDocs.put(key, doc.body, { ttl: DISCOVERY_TTL_SECONDS }));
  }
  return doc;
}

/** A public setting from KV, else `read()` (kept for SETTING_TTL_SECONDS). */
export async function cachedSetting(key: string, read: () => Promise<boolean>): Promise<boolean> {
  const hit = await readQuietly(() => publicSettings.get(key));
  if (typeof hit === "boolean") {
    return hit;
  }
  const value = await read();
  writeLater(() => publicSettings.put(key, value, { ttl: SETTING_TTL_SECONDS }));
  return value;
}

/** Clears a public setting after a write (awaited: the caller's answer should not outrun it). */
export async function forgetSetting(key: string): Promise<void> {
  try {
    await publicSettings.delete(key);
  } catch {
    // The TTL still ends it.
  }
}
