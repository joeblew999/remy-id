// Fail closed without BETTER_AUTH_SECRET (used by src/auth.ts on every request).
// A production build already refuses: Void throws "auth: Missing Better Auth secret" while building
// the auth instance, so every request answers HTTP 500 (checked with `vp preview`). A dev server
// (`vp dev`) instead falls back to Void's well-known development secret; that is fine on localhost,
// but never for a dev server reached through a LAN address or a tunnel.
import { readStringProp } from "../setup/setup-spec";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Throws unless BETTER_AUTH_SECRET is set or the request is for localhost. */
export function assertAuthSecret(env: unknown, requestUrl: string | undefined): void {
  // No request: a build tool reading the config (e.g. `bun run db:generate`), not a session.
  if (readStringProp(env, "BETTER_AUTH_SECRET") || requestUrl === undefined) {
    return;
  }
  const host = URL.canParse(requestUrl) ? new URL(requestUrl).hostname.toLowerCase() : "";
  if (!LOOPBACK_HOSTS.has(host) && !host.endsWith(".localhost")) {
    throw new Error(
      "remy-id: BETTER_AUTH_SECRET is not set. Refusing to sign sessions with a default secret; restore it with: bun run setup secrets -- --sync",
    );
  }
}
