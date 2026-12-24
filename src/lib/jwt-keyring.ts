// The jwt plugin's keyring (src/auth.ts `jwt({ adapter: signingKeyring })`): Better Auth's own key
// selection, plus a start time (src/lib/key-schedule.ts says why).
//
// The plugin asks `adapter.getJwks(ctx)` for the keys every time it publishes /jwks, signs a token
// (resolveSigningKey: id_tokens, JWT access tokens, logout and security-event tokens) or verifies
// one, then applies its own rules: /jwks publishes keys until expiresAt + gracePeriod, the signer
// takes the newest unexpired `createdAt`. This hook reads the same `jwks` rows the plugin would
// (Better Auth's adapter, in its transaction if one is open) and leaves out, everywhere but /jwks,
// keys whose `createdAt` hasn't come yet: published ahead, never used to sign before their start.
// Minting stays Better Auth's (createJwk, and its lazy mint when no key is left).
//
// No database code of Remy ID's own and no @auth-schema: src/auth.ts loads this at import time.
import { getCurrentAdapter } from "better-auth";
import type { GenericEndpointContext } from "better-auth";
import type { Jwk } from "better-auth/plugins";
import { JWKS_GRACE_SECONDS } from "./key-spec";

/** The jwt plugin's JWKS endpoint path (`jwks.jwksPath` is not set). */
export const JWKS_PATH = "/jwks";

/** `jwt({ jwks })`, also what Remy ID mints its own keys with (src/lib/keys.ts). */
export const SIGNING_JWKS = { gracePeriod: JWKS_GRACE_SECONDS } as const;

/** Whether this call publishes the JWKS (every key) rather than signing or verifying. */
function publishes(ctx: GenericEndpointContext): boolean {
  // A context built from Better Auth's context alone (security events) has no path: it signs.
  return "path" in ctx && ctx.path === JWKS_PATH;
}

export const signingKeyring = {
  async getJwks(ctx: GenericEndpointContext): Promise<Array<Jwk>> {
    const adapter = await getCurrentAdapter(ctx.context.adapter);
    const keys = await adapter.findMany<Jwk>({ model: "jwks" });
    if (publishes(ctx)) {
      return keys;
    }
    const now = Date.now();
    return keys.filter((key) => key.createdAt.getTime() <= now);
  },
};
