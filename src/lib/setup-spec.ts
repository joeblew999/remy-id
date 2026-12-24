// Single source of truth for Remy ID's canonical origins, vault folder, MCP endpoint, and provider URLs.
// Imported by the oRPC router (src/app/router.ts), auth config (src/auth.ts), MCP route, and CLI scripts.
import { z } from "zod";

export const REMY_ID_VAULT_FOLDER = "Projects/remy-id";
export const REMY_ID_APP_NAME = "Remy ID";
export const REMY_ID_CLIENT_NAME = "remy-id";
export const REMY_ID_PRIMARY_HOST = "remy-id.ubuntusoftware.net";
export const REMY_ID_WORKERS_HOST = "remy-id.gedw99.workers.dev";
export const REMY_ID_ORIGINS = [
  `https://${REMY_ID_PRIMARY_HOST}`,
  `https://${REMY_ID_WORKERS_HOST}`,
] as const;
export const REMY_ID_ISSUER = `${REMY_ID_ORIGINS[0]}/api/auth`;
/** Where Apple posts Sign in with Apple's server-to-server notices (src/lib/apple-notifications.ts). */
export const REMY_ID_APPLE_NOTIFICATIONS_URL = `${REMY_ID_ISSUER}/apple/notifications`;
/** Public pages Google's consent screen links to (Branding). */
export const REMY_ID_HOME_URL = REMY_ID_ORIGINS[0];
export const REMY_ID_PRIVACY_URL = "https://ubuntusoftware.net/privacy-policy";
export const REMY_ID_MCP_URL = `${REMY_ID_ORIGINS[0]}/api/mcp`;
export const REMY_ID_MCP_METADATA_URL = `${REMY_ID_ORIGINS[0]}/.well-known/oauth-protected-resource`;
/**
 * The one OAuth client MCP connectors sign in with (Remy ID has no dynamic client registration).
 * Staff-only: only ADMIN_EMAILS can finish its sign-in. `bun run setup mcp` registers it and keeps
 * its ID and secret in NodeWarden as MCP_CLIENT_ID / MCP_CLIENT_SECRET (the env var Claude Code reads).
 */
export const REMY_ID_MCP_CLIENT_ID = "remy-id-mcp";
export const REMY_ID_MCP_CLIENT_NAME = "Remy ID MCP";
/** Fixed loopback port for Claude Code: `claude mcp add --callback-port`. */
export const REMY_ID_MCP_CALLBACK_PORT = 33_418;
/**
 * claude.ai and Claude Desktop, then Claude Code's loopback callback in both spellings. The http
 * ones are the only http redirects a web client may use on production, and only this client
 * (src/lib/admin.ts webHttpRedirectAllowed); its secret is still required at /oauth2/token.
 */
export const REMY_ID_MCP_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  `http://localhost:${REMY_ID_MCP_CALLBACK_PORT}/callback`,
  `http://127.0.0.1:${REMY_ID_MCP_CALLBACK_PORT}/callback`,
] as const;
/**
 * missing: not registered · ok: registered, enabled, staff-only, with Remy ID scopes · open: any user can finish its
 * sign-in · disabled · stale: registered for no Remy ID scope, so its tokens can do nothing (`bun run setup mcp`).
 */
export const MCP_CLIENT_STATES = ["missing", "ok", "open", "disabled", "stale"] as const;
export type McpClientState = (typeof MCP_CLIENT_STATES)[number];
export const REMY_ID_MCP_SECRET_NAMES = ["MCP_CLIENT_ID", "MCP_CLIENT_SECRET"] as const;
/** How Claude Code connects (reads MCP_CLIENT_SECRET from the environment fnox provides). */
export const REMY_ID_MCP_CLAUDE_CODE_COMMAND = `fnox exec -- claude mcp add --transport http --client-id ${REMY_ID_MCP_CLIENT_ID} --client-secret --callback-port ${REMY_ID_MCP_CALLBACK_PORT} remy-id ${REMY_ID_ORIGINS[0]}/api/mcp`;
export const APPLE_TRUSTED_ORIGIN = "https://appleid.apple.com";

export const SOCIAL_PROVIDER_IDS = ["google", "apple"] as const;
export type SocialProviderId = (typeof SOCIAL_PROVIDER_IDS)[number];

export function providerDomains(): Array<string> {
  return REMY_ID_ORIGINS.map((origin) => new URL(origin).host);
}

/** Google "Authorised domains": the registrable parent of each origin host (drop the first label). */
export function authorizedDomains(): Array<string> {
  return [...new Set(providerDomains().map((host) => host.split(".").slice(1).join(".")))];
}

export function providerRedirectUris(provider: SocialProviderId): Array<string> {
  return REMY_ID_ORIGINS.map((origin) => `${origin}/api/auth/callback/${provider}`);
}

/** The Worker secrets / NodeWarden items a provider needs, its client ID first. */
export function providerSecretNames(provider: "google"): [string, string];
export function providerSecretNames(provider: "apple"): [string, string, string, string];
export function providerSecretNames(provider: SocialProviderId): Array<string>;
export function providerSecretNames(provider: SocialProviderId): Array<string> {
  if (provider === "google") {
    return ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];
  }
  // Apple: the Services ID and the key itself (Team ID, Key ID, the .p8). Remy ID mints its own
  // short-lived client secrets from the key (src/lib/apple.ts), so no secret is stored to expire.
  return ["APPLE_CLIENT_ID", "APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"];
}

/** Extracts the public numeric GCP project prefix from a Google OAuth Client ID (never a secret). */
export function parseGcpProjectNumber(clientId: string): string | null {
  const match = clientId.trim().match(/^(\d+)-/);
  return match ? match[1] : null;
}

/** Reads the `exp` claim (epoch ms) from a JWT payload without returning or exposing the token. */
export function decodeJwtExp(token: string): number | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return null;
  }
  try {
    const b64 = parts[1].replaceAll("-", "+").replaceAll("_", "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = atob(padded);
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null || !("exp" in parsed)) {
      return null;
    }
    const exp = parsed.exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** One `{ [key]: string }` schema per property name read (a handful of Worker secret names). */
const stringPropSchemas = new Map<string, z.ZodObject<Record<string, z.ZodString>>>();

function stringPropSchema(key: string): z.ZodObject<Record<string, z.ZodString>> {
  let schema = stringPropSchemas.get(key);
  if (!schema) {
    schema = z.object({ [key]: z.string() });
    stringPropSchemas.set(key, schema);
  }
  return schema;
}

/**
 * Reads a trimmed string property (e.g. a Worker secret from `env`), or "" when absent or not a
 * string. Parsed with zod, which reads `obj[key]` like plain property access, so getters and Void's
 * env Proxy behave exactly as they do for `env.KEY`.
 */
export function readStringProp(obj: unknown, key: string): string {
  const parsed = stringPropSchema(key).safeParse(obj);
  return parsed.success ? parsed.data[key].trim() : "";
}

export function hasNonEmptyStringProp(obj: unknown, key: string): boolean {
  return readStringProp(obj, key).length > 0;
}

/** What `setup mcp` and the checklist say about the MCP client in each state. */
export const MCP_CLIENT_DETAIL: Record<McpClientState, string> = {
  missing: `No MCP client yet: bun run setup mcp registers ${REMY_ID_MCP_CLIENT_ID}`,
  ok: `${REMY_ID_MCP_CLIENT_ID} registered, staff-only`,
  open: `${REMY_ID_MCP_CLIENT_ID} is open to every user: make it staff-only in /admin/clients`,
  disabled: `${REMY_ID_MCP_CLIENT_ID} is disabled: enable it in /admin/clients`,
  stale: `${REMY_ID_MCP_CLIENT_ID} has no Remy ID scopes yet: bun run setup mcp grants them (then reconnect)`,
};
