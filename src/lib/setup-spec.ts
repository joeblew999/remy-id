// Single source of truth for Remy ID's origins, secrets store, MCP endpoint and provider URLs, per
// target (src/lib/deploy-targets.ts): remyIdSite(target) for the CLIs, which know their target from
// the target runner (cli/target.ts), and siteForUrl(request URL, the Worker's own target) for the
// Worker, which answers for the target it was deployed as (src/lib/worker-site.ts requestSite).
// Imported by the oRPC router (src/app/router.ts), auth config (src/auth.ts), the MCP door and
// metadata route, and the CLI.
import { z } from "zod";
import {
  deployTargetForUrl,
  instanceTargets,
  targetCommand,
  targetOrigins,
} from "./deploy-targets";
import type { DeployTarget } from "./deploy-targets";
import { INSTANCE } from "./instance";
import type { Instance, SecretsStoreKind } from "./instance";

export const REMY_ID_APP_NAME = "Remy ID";
/** The privacy policy Google's consent screen links to: the instance's (remy-id.instance.json). */
export const REMY_ID_PRIVACY_URL: string | null = INSTANCE.privacyUrl;
/**
 * The one OAuth client MCP connectors sign in with (Remy ID has no dynamic client registration).
 * Staff-only: only staff can finish its sign-in. A public client (native: PKCE, no secret, since
 * plans/product.md stage 8), so connecting an MCP client needs nothing from the secrets store:
 * `bun run setup mcp` registers it, `bun run mcp:connect` prints the client's own add command.
 */
export const REMY_ID_MCP_CLIENT_ID = "remy-id-mcp";
export const REMY_ID_MCP_CLIENT_NAME = "Remy ID MCP";
/** Fixed loopback port for Claude Code: `claude mcp add --callback-port`. */
export const REMY_ID_MCP_CALLBACK_PORT = 33_418;
/**
 * claude.ai and Claude Desktop, then Claude Code's loopback callback in both spellings. As a native
 * client the loopback ones match on any port (RFC 8252 §7.3). While a target still has the older
 * web (confidential) registration, they are the only http redirects a web client may use there
 * (src/lib/admin.ts webHttpRedirectAllowed).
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
export const MCP_CLIENT_STATES = [
  "missing",
  "ok",
  "open",
  "disabled",
  "stale",
  "confidential",
] as const;
export type McpClientState = (typeof MCP_CLIENT_STATES)[number];
/**
 * Where the MCP client's ID and secret were kept while it was a confidential client (before stage 8).
 * `bun run setup mcp` removes these copies when it re-registers the client as a public one.
 */
export const REMY_ID_MCP_SECRET_NAMES = ["MCP_CLIENT_ID", "MCP_CLIENT_SECRET"] as const;

/**
 * The command line's own OAuth client (setup item `cli`; plans/product.md stage 8): one per target,
 * `<worker>-cli`, a public (native) client with a loopback redirect and PKCE (RFC 8252), staff-only.
 * `bun run admin login` signs a person in with it, so the CLI acts as that person.
 */
export function cliClientId(target: DeployTarget): string {
  return `${target.worker}-cli`;
}
export const REMY_ID_CLI_CLIENT_NAME = "Remy ID command line";
/** The loopback redirect it registers: any port matches (RFC 8252 §7.3), the CLI picks a free one. */
export const REMY_ID_CLI_REDIRECT_URI = "http://127.0.0.1/callback";
/** What `bun run admin login` asks for: who the person is, and a refresh token to stay signed in. */
export const REMY_ID_CLI_SCOPES = ["openid", "profile", "email", "offline_access"] as const;
/**
 * missing: not registered · ok: registered, enabled, staff-only, as it should be · open: any user can
 * finish its sign-in · disabled · drifted: its type, redirect or scopes differ (`bun run setup cli`).
 */
export const CLI_CLIENT_STATES = ["missing", "ok", "open", "disabled", "drifted"] as const;
export type CliClientState = (typeof CLI_CLIENT_STATES)[number];

/**
 * Where the Setup CLI keeps a target's secrets, as staff read it: the instance's configured store
 * (remy-id.instance.json `secrets.store`) and the target's place in it. The Worker can't see which
 * store a CLI run used; this is the one the instance names.
 */
export interface SecretsStoreFacts {
  readonly kind: SecretsStoreKind;
  /** "the env store", "NodeWarden (through fnox)" or "Sigillo". */
  readonly label: string;
  /** The target's place in it: `.remy-id/staging.env`, `Projects/remy-id-staging`, `remy-id/staging`. */
  readonly place: string;
}

/** The instance's secrets store for one target (SecretsStoreFacts). */
export function secretsStoreFacts(
  target: DeployTarget,
  kind: SecretsStoreKind = INSTANCE.secretsStore,
  secretsOrigin: string | null = INSTANCE.secretsOrigin,
): SecretsStoreFacts {
  const sigilloPlace = `${target.secrets.project}/${target.secrets.environment}`;
  if (kind === "env") {
    return { kind, label: "the env store", place: `.remy-id/${target.name}.env` };
  }
  if (kind === "sigillo") {
    return { kind, label: "Sigillo", place: sigilloPlace };
  }
  return {
    kind,
    label: "NodeWarden (through fnox)",
    place: secretsOrigin
      ? `${target.vaultFolder}, or Sigillo ${sigilloPlace} when this Mac's keychain holds its tokens`
      : target.vaultFolder,
  };
}

/**
 * How Claude Code connects to a target's MCP endpoint, with a server name per target so both can be
 * connected side by side. remy-id-mcp is a public client, so it takes only `--client-id` (no
 * secret, nothing from the secrets store); `bun run mcp:connect` prints it, or runs it with --apply.
 */
export function claudeCodeCommand(target: DeployTarget): string {
  return claudeCodeArgs(target).join(" ");
}

/**
 * claudeCodeCommand's words, for running it (`bun run mcp:connect -- --apply`): `name` is the
 * server's name in Claude Code (the Worker's by default), `scope` Claude Code's `--scope` (local,
 * user or project; Claude Code's default when absent).
 */
export function claudeCodeArgs(
  target: DeployTarget,
  options: { name?: string; scope?: string } = {},
): Array<string> {
  const mcpUrl = `${targetOrigins(target)[0]}/api/mcp`;
  return [
    "claude",
    "mcp",
    "add",
    "--transport",
    "http",
    ...(options.scope ? ["--scope", options.scope] : []),
    "--client-id",
    REMY_ID_MCP_CLIENT_ID,
    "--callback-port",
    String(REMY_ID_MCP_CALLBACK_PORT),
    options.name ?? target.worker,
    mcpUrl,
  ];
}

/** One target's public facts: where it answers, its issuer and MCP endpoint, its secrets store. */
export interface RemyIdSite {
  readonly target: DeployTarget;
  /** The custom domain first (canonical), then the workers.dev host when the instance names it. */
  readonly origins: readonly [string, ...Array<string>];
  /** The canonical origin (custom domain): the home page, the issuer's and MCP's base. */
  readonly origin: string;
  readonly issuer: string;
  /** Where Apple posts Sign in with Apple's server-to-server notices (src/lib/apple-notifications.ts). */
  readonly appleNotificationsUrl: string;
  readonly mcpUrl: string;
  /** RFC 9728 metadata for mcpUrl (src/routes/.well-known/oauth-protected-resource.ts). */
  readonly mcpMetadataUrl: string;
  /** How Claude Code connects (claudeCodeCommand). */
  readonly mcpClaudeCodeCommand: string;
  /** Its NodeWarden folder (the fnox store's place; Projects/<worker>). */
  readonly vaultFolder: string;
  /** The instance's secrets store and the target's place in it. */
  readonly secretsStore: SecretsStoreFacts;
  /** The name of what Remy ID creates at a provider for it: its Turnstile widget, its Google OAuth client. */
  readonly clientName: string;
  /** The privacy policy Google's consent screen links to (the instance's privacyUrl), if any. */
  readonly privacyUrl: string | null;
}

/**
 * The facts of one target (the CLIs: cliSite() in cli/_lib.ts). `instance` is the one the target
 * belongs to: the compiled-in one, or the Worker's own from its REMY_ID_INSTANCE_JSON var
 * (src/lib/worker-site.ts workerInstance).
 */
export function remyIdSite(target: DeployTarget, instance: Instance = INSTANCE): RemyIdSite {
  const origins = targetOrigins(target);
  const origin = origins[0];
  const issuer = `${origin}/api/auth`;
  const mcpUrl = `${origin}/api/mcp`;
  return {
    target,
    origins,
    origin,
    issuer,
    appleNotificationsUrl: `${issuer}/apple/notifications`,
    mcpUrl,
    mcpMetadataUrl: `${origin}/.well-known/oauth-protected-resource`,
    mcpClaudeCodeCommand: claudeCodeCommand(target),
    vaultFolder: target.vaultFolder,
    secretsStore: secretsStoreFacts(target, instance.secretsStore, instance.secretsOrigin),
    clientName: target.worker,
    privacyUrl: instance.privacyUrl,
  };
}

/**
 * The facts of the target a request reached (the Worker: src/lib/worker-site.ts requestSite).
 * `configured` is the target the Worker was deployed as (its WORKER_TARGET_VAR); see
 * deployTargetForUrl. `instance` is the Worker's instance: compiled in, or from its own var.
 */
export function siteForUrl(
  url: string | undefined,
  configured: string | undefined,
  instance: Instance = INSTANCE,
): RemyIdSite {
  const targets = instance === INSTANCE ? undefined : instanceTargets(instance);
  return remyIdSite(deployTargetForUrl(url, configured, targets), instance);
}

/** A `bun run` command for this site's target (`-- --target staging` on staging). */
export function siteCommand(site: RemyIdSite, command: string): string {
  return targetCommand(command, site.target);
}

export const APPLE_TRUSTED_ORIGIN = "https://appleid.apple.com";

export const SOCIAL_PROVIDER_IDS = ["google", "apple"] as const;
export type SocialProviderId = (typeof SOCIAL_PROVIDER_IDS)[number];

export function providerDomains(site: RemyIdSite): Array<string> {
  return site.origins.map((origin) => new URL(origin).host);
}

/** Google "Authorised domains": the registrable parent of each origin host (drop the first label). */
export function authorizedDomains(site: RemyIdSite): Array<string> {
  return [...new Set(providerDomains(site).map((host) => host.split(".").slice(1).join(".")))];
}

export function providerRedirectUris(provider: SocialProviderId, site: RemyIdSite): Array<string> {
  return site.origins.map((origin) => `${origin}/api/auth/callback/${provider}`);
}

/** The Worker secrets (and secrets store items) a provider needs, its client ID first. */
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
  confidential: `${REMY_ID_MCP_CLIENT_ID} still needs a secret to connect: bun run setup mcp makes it a public client (connected clients then sign in again)`,
};

/**
 * The public client the /docs/try page signs in with (plans/product.md stage 6): PKCE with no
 * secret, not first party (so no `staff` claim), open to anyone, with the consent screen, sending
 * people back to /docs/try at each of the site's addresses. `bun run setup docs-try` (setup.restore,
 * the Worker itself) registers it; setup.remove deletes it (src/lib/docs-try.ts).
 */
export const DOCS_TRY_CLIENT_ID = "remy-id-docs-try";
/** The name /consent shows a person signing in on /docs/try. */
export const DOCS_TRY_CLIENT_NAME = "Remy ID documentation";
export const DOCS_TRY_PATH = "/docs/try";
/** What the page asks for: who the person is, and no refresh token to leave behind. */
export const DOCS_TRY_SCOPES = ["openid", "profile", "email"] as const;
/**
 * missing: not registered · ok: registered as /docs/try needs it · disabled · drifted: its
 * redirects, type or policy differ from what the page needs (`bun run setup docs-try` sets them).
 */
export const DOCS_TRY_CLIENT_STATES = ["missing", "ok", "disabled", "drifted"] as const;
export type DocsTryClientState = (typeof DOCS_TRY_CLIENT_STATES)[number];

/** Where /docs/try sends people back to, at each of these addresses. */
export function docsTryRedirectUris(origins: ReadonlyArray<string>): Array<string> {
  return [...new Set(origins.map((origin) => `${origin}${DOCS_TRY_PATH}`))];
}

/** What `setup docs-try` and the checklist say about the client in each state. */
export const DOCS_TRY_DETAIL: Record<DocsTryClientState, string> = {
  missing: `No client for ${DOCS_TRY_PATH} yet: bun run setup docs-try registers ${DOCS_TRY_CLIENT_ID}`,
  ok: `${DOCS_TRY_CLIENT_ID} registered: a public client, not first party, back to ${DOCS_TRY_PATH}`,
  disabled: `${DOCS_TRY_CLIENT_ID} is disabled: enable it in /admin/clients`,
  drifted: `${DOCS_TRY_CLIENT_ID} differs from what ${DOCS_TRY_PATH} needs: bun run setup docs-try sets it again`,
};

/** What `setup cli` and the checklist say about the command-line client in each state. */
export function cliClientDetail(clientId: string, state: CliClientState): string {
  switch (state) {
    case "missing": {
      return `No command-line client yet: bun run setup cli registers ${clientId}`;
    }
    case "ok": {
      return `${clientId} registered, staff-only: staff sign in with bun run admin login`;
    }
    case "open": {
      return `${clientId} is open to every user: bun run setup cli makes it staff-only again`;
    }
    case "disabled": {
      return `${clientId} is disabled: enable it in /admin/clients`;
    }
    case "drifted": {
      return `${clientId} is not registered as setup leaves it: bun run setup cli registers it again`;
    }
  }
}
