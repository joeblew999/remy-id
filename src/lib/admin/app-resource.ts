// Each Remy app's protected resource (RFC 8707): the `resource` its apps ask for, and the `aud` of
// the JWT access tokens Remy ID then issues for it (RFC 9068), which the app's own API verifies
// locally against /api/auth/jwks (clients/README.md, "Checking access tokens in your API"). No
// database code, so the contract and the CLI can import it.
//
// Derived from the app id, never typed in: apps.add creates the resource row and links the app's
// clients to it, apps.update keeps it in step, apps.remove deletes it (src/lib/app-registry.ts).
// Only the app's own clients may ask for it (src/lib/app-resource-gate.ts).

/** `api://<app id>`: an absolute URI with no fragment or query (RFC 8707 §2). */
const APP_RESOURCE = /^api:\/\/([a-z][a-z0-9-]{1,62})$/;

/**
 * How long an app's access token lives, in seconds. Short, because an app checks it locally and
 * Remy ID can't recall it: a disabled person, a revoked refresh token or a signed-out session stays
 * valid at the app's API until it expires (plus the verifier's leeway). Refresh tokens stay opaque
 * and revocable, so this is the whole gap.
 */
export const APP_ACCESS_TOKEN_SECONDS = 15 * 60;

/** The resource (and access-token `aud`) of app `appId`. */
export function appResource(appId: string): string {
  return `api://${appId}`;
}

/** The app id an app resource names, or null for any other resource (e.g. /api/mcp). */
export function appIdOfResource(resource: string): string | null {
  return APP_RESOURCE.exec(resource)?.[1] ?? null;
}
