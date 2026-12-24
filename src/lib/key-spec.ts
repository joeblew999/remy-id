// Signing-key timings shared by src/auth.ts, the keys procedures and the core-secrets CLI (no
// database code, so cli/ can import it).

/**
 * How long /api/auth/jwks keeps publishing a key's public half after it expired (src/auth.ts passes
 * it to the jwt plugin as `jwks.gracePeriod`), so tokens signed before then still verify in other
 * Remy apps. Longer than any token Remy ID signs (id_token 10 h, JWT access token 1 h).
 */
export const JWKS_GRACE_DAYS = 30;
export const JWKS_GRACE_SECONDS = JWKS_GRACE_DAYS * 24 * 60 * 60;

/** Audit detail for expireKeysForNewSecret. */
export const NEW_SECRET_KEYS_DETAIL =
  "Expired every signing key at once: a new BETTER_AUTH_SECRET can't decrypt their private keys";
