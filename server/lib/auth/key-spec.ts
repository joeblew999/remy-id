// Signing-key timings shared by src/auth.ts, the keys procedures, the key job and the core-secrets
// CLI (no database code, so cli/ and the pages can import it). How they are used:
// src/lib/key-schedule.ts.

/**
 * How long /api/auth/jwks keeps publishing a key's public half after it expired (src/auth.ts passes
 * it to the jwt plugin as `jwks.gracePeriod`), so tokens signed before then still verify in other
 * Remy apps. Longer than any token Remy ID signs (id_token 10 h; JWT access tokens: an app's
 * 15 minutes, src/lib/app-resource.ts, and /api/mcp's 1 h).
 */
export const JWKS_GRACE_DAYS = 30;
export const JWKS_GRACE_SECONDS = JWKS_GRACE_DAYS * 24 * 60 * 60;

/** How long one key signs before the key job (src/crons/signing-keys.ts) replaces it. */
export const KEY_ROTATION_DAYS = 90;

/**
 * How long the next key sits in /api/auth/jwks before it signs anything, so every app's cached
 * JWKS (most cache for a day at most; the shared client fetches again on an unknown kid) already
 * has it when the first token signed with it arrives.
 */
export const KEY_PREPUBLISH_HOURS = 48;

const HOUR_MS = 60 * 60 * 1000;

/** The timings in milliseconds, as src/lib/key-schedule.ts reads them. */
export interface KeyTimings {
  rotationMs: number;
  prepublishMs: number;
  graceMs: number;
}

export const KEY_TIMINGS: KeyTimings = {
  rotationMs: KEY_ROTATION_DAYS * 24 * HOUR_MS,
  prepublishMs: KEY_PREPUBLISH_HOURS * HOUR_MS,
  graceMs: JWKS_GRACE_SECONDS * 1000,
};

/**
 * Until when /api/auth/jwks publishes a key with this expiry (the jwt plugin's own rule):
 * null = no end planned yet.
 */
export function publishedUntil(expiresAt: number | null): number | null {
  return expiresAt === null ? null : expiresAt + KEY_TIMINGS.graceMs;
}

/** Audit detail for expireKeysForNewSecret. */
export const NEW_SECRET_KEYS_DETAIL =
  "Expired every signing key at once: a new BETTER_AUTH_SECRET can't decrypt their private keys";
