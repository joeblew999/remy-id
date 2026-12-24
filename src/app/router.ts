// oRPC router implementation for remy-id: every router is built on the shared `os` (src/app/rpc.ts,
// which enforces each procedure's access rule) and assembled here.
// setup.status returns live readiness flags + canonical URLs/steps + safe public metadata for Google,
// Apple, and MCP; callers holding setup:read get the full (staff) view.
// Never returns secret values over HTTP — only key names, booleans, the public GCP project prefix and
// the Apple key's public thumbprint.
import type { ProviderSetup } from "../contract";
import { credentialEmail } from "../lib/access";
import { appleSetupFacts, appleSetupHealth } from "../lib/apple-setup";
import { APP_COMMAND, listApps, registryAppleBundleIds, summarizeApps } from "../lib/app-registry";
import { adminArea } from "../lib/admin-catalog";
import { readAppleSettings } from "../lib/apple";
import { DEV_PROVIDERS_STRAY, devProviders, storedDevProviders } from "../lib/dev-providers";
import type { AppleSetupFacts, AppleSetupHealth } from "../lib/apple-setup";
import {
  EMAIL_OTP_DETAIL,
  orderChecks,
  pairStatus,
  pickNextAction,
  setupCheck,
  setupItem,
  setupProgress,
} from "../lib/setup-checklist";
import type { SetupCheck } from "../lib/setup-checklist";
// Admin procedures (clients, users, audit, keys) live in ./routers — see plans/alignment.md.
import { adminRouter } from "./routers";
import { accountRouter } from "./routers/account";
import { appsRouter } from "./routers/apps";
import { publicRouter } from "./routers/public";
import { setupRemove } from "./routers/setup-remove";
import { setupRestore } from "./routers/setup-restore";
import { assemble, nameProcedures, os } from "./rpc";
import { isEmailOtpEnabled } from "../lib/settings";
import { MCP_TOOL_NAMES } from "../lib/mcp-tools";
import { MCP_CLIENT_DETAIL, mcpClientState } from "../lib/setup-mcp";
import {
  appleGuide,
  googleGuide,
  probeGoogleSetup,
  removalGuide,
  toNumberedSteps,
} from "../lib/setup-providers";
import {
  REMY_ID_ISSUER,
  REMY_ID_MCP_CLAUDE_CODE_COMMAND,
  REMY_ID_MCP_CLIENT_ID,
  REMY_ID_MCP_METADATA_URL,
  REMY_ID_MCP_REDIRECT_URIS,
  REMY_ID_MCP_URL,
  REMY_ID_ORIGINS,
  REMY_ID_VAULT_FOLDER,
  parseGcpProjectNumber,
  providerRedirectUris,
  providerSecretNames,
  readStringProp,
} from "../lib/setup-spec";

const ORIGINS = [...REMY_ID_ORIGINS];

function readEnvValue(env: unknown, key: string): string {
  return readStringProp(env, key);
}

function resolveProviderState(
  hasId: boolean,
  hasSecret: boolean,
  secretNames: [string, string],
): { state: ProviderSetup["state"]; configuredKeys: Array<string>; missingKeys: Array<string> } {
  const configuredKeys = secretNames.filter((_, i) => [hasId, hasSecret][i]);
  const missingKeys = secretNames.filter((_, i) => ![hasId, hasSecret][i]);
  const state: ProviderSetup["state"] =
    hasId && hasSecret ? "enabled" : configuredKeys.length > 0 ? "partial" : "not_configured";
  return { state, configuredKeys, missingKeys };
}

function buildGoogleProvider(
  clientId: string,
  hasSecret: boolean,
  adminEmail: string | null,
  probeWarning: string | null = null,
  /** Staff only: which client the removal steps should delete (public, but kept off the anonymous view). */
  removeClientId: string | null = null,
): ProviderSetup {
  const secretNames = providerSecretNames("google");
  const redirectUris = providerRedirectUris("google");
  const hasId = clientId.length > 0;
  const { state, configuredKeys, missingKeys } = resolveProviderState(
    hasId,
    hasSecret,
    secretNames,
  );
  const projectNumber = hasId ? parseGcpProjectNumber(clientId) : null;
  const hint = projectNumber ? `GCP project ${projectNumber}` : null;
  const warning =
    probeWarning ??
    (state === "enabled" && hasId && !clientId.endsWith(".apps.googleusercontent.com")
      ? "GOOGLE_CLIENT_ID does not end with .apps.googleusercontent.com — double-check the value."
      : null);

  return {
    id: "google",
    name: "Google Sign-In",
    required: false,
    state,
    vaultFolder: REMY_ID_VAULT_FOLDER,
    secretNames,
    configuredKeys,
    missingKeys,
    hint,
    warning,
    callbackUrl: redirectUris[0],
    setupCommand: "bun run setup google",
    openCommand: "bun run setup google -- --open",
    steps: toNumberedSteps(googleGuide({ contactEmail: adminEmail })),
    removeSteps: toNumberedSteps(removalGuide("google", { clientId: removeClientId })),
  };
}

/**
 * Apple's card: which of its four values are set (src/lib/apple-setup.ts), and for staff whether
 * Apple accepts them (the same probe as `bun run doctor`). `removeServicesId`: staff only.
 */
function buildAppleProvider(
  facts: AppleSetupFacts,
  health: AppleSetupHealth,
  removeServicesId: string | null = null,
): ProviderSetup {
  return {
    id: "apple",
    name: "Sign in with Apple",
    required: false,
    state: facts.state,
    vaultFolder: REMY_ID_VAULT_FOLDER,
    secretNames: providerSecretNames("apple"),
    configuredKeys: facts.configuredKeys,
    missingKeys: facts.missingKeys,
    hint: health.detail,
    warning: health.warning,
    callbackUrl: providerRedirectUris("apple")[0],
    setupCommand: "bun run setup apple",
    openCommand: "bun run setup apple -- --open",
    steps: toNumberedSteps(appleGuide()),
    removeSteps: toNumberedSteps(removalGuide("apple", { clientId: removeServicesId })),
  };
}

/** One checklist row for a social provider, derived from the provider card the Worker already built. */
function providerCheck(provider: ProviderSetup): SetupCheck {
  if (provider.state === "enabled") {
    if (provider.warning) {
      // e.g. Google or Apple refusing the values: same fix command the CLI suggests.
      return setupCheck(
        provider.id,
        "warn",
        provider.warning,
        `${setupItem(provider.id).command} -- --wizard`,
      );
    }
    return setupCheck(
      provider.id,
      "ok",
      provider.hint ? `Set on Worker · ${provider.hint}` : "Set on Worker",
    );
  }
  const missing = provider.secretNames.filter((name) => !provider.configuredKeys.includes(name));
  const status = missing.length === provider.secretNames.length ? "missing" : "drifted";
  return setupCheck(
    provider.id,
    status,
    status === "drifted"
      ? `Incomplete on Worker: missing ${missing.join(", ")}`
      : "Not configured yet",
  );
}

/** setup.status's apps line: the registry's count and problems (never fails the status). */
async function appsSummary(env: unknown, requestUrl: string | undefined) {
  try {
    // Local dev with `bun run fake:providers`: the fake Apple's key stands in for Remy ID's.
    const dev = await devProviders(requestUrl);
    const { apps } = await listApps(env, dev?.apple ?? readAppleSettings(env));
    const summary = summarizeApps(apps);
    // Only `bun run fake:providers` writes this, to a LOCAL D1; a deployed Worker ignores it.
    if (!dev && (await storedDevProviders())) {
      summary.problems.push(DEV_PROVIDERS_STRAY);
    }
    return { ...summary, page: adminArea("apps").page, command: `${APP_COMMAND} list` };
  } catch {
    return null;
  }
}

export const router = nameProcedures(
  assemble({
    ...adminRouter,
    apps: appsRouter,
    account: accountRouter,
    public: publicRouter,
    setup: {
      status: os.setup.status.handler(async ({ context }) => {
        const turnstileSiteKey = readEnvValue(context.env, "TURNSTILE_SITE_KEY");
        const googleId = readEnvValue(context.env, "GOOGLE_CLIENT_ID");
        const googleSecret = readEnvValue(context.env, "GOOGLE_CLIENT_SECRET");
        const appleFacts = await appleSetupFacts(context.env, await registryAppleBundleIds());
        // emailOtpEnabled: an admin can switch email codes off (setup.remove) and on (setup.restore).
        // The full (staff) view: setup:read (staff sessions, the signed CLI, MCP tokens with it).
        const staff = context.access.scopes.has("setup:read");
        const [mcpClient, emailOtpEnabled] = await Promise.all([
          mcpClientState(),
          isEmailOtpEnabled(),
        ]);
        const turnstileEnabled = turnstileSiteKey.length > 0;
        const adminEmail = staff ? credentialEmail(context.credential) : null;
        // Same contact email the CLI wizard copies: the first ADMIN_EMAILS entry (staff only).
        const firstAdmin = readEnvValue(context.env, "ADMIN_EMAILS").split(",")[0]?.trim();
        const contactEmail = staff ? firstAdmin || adminEmail : null;
        // Ask Google whether sign-in can actually work: client ID + redirect URI, and the client
        // secret (staff only, so the public endpoint can't be used to make the Worker call Google).
        // Shared with `bun run doctor` and the wizard.
        const googleProbe =
          staff && googleId && googleSecret
            ? await probeGoogleSetup(googleId, googleSecret, providerRedirectUris("google")[0])
            : null;
        const google = buildGoogleProvider(
          googleId,
          googleSecret.length > 0,
          contactEmail,
          googleProbe,
          staff ? googleId : null,
        );
        // Apple: Services ID + return URL (authorize page), a client secret minted from the key, and
        // each app's bundle ID. Staff only, like Google's.
        const appleHealth = await appleSetupHealth(appleFacts, {
          redirectUri: providerRedirectUris("apple")[0],
          probe: staff,
        });
        const apple = buildAppleProvider(
          appleFacts,
          appleHealth,
          staff ? (appleFacts.settings?.servicesId ?? null) : null,
        );

        const coreKeys = ["BETTER_AUTH_SECRET", "ADMIN_EMAILS"] as const;
        const core = pairStatus(coreKeys, [
          readEnvValue(context.env, coreKeys[0]).length > 0,
          readEnvValue(context.env, coreKeys[1]).length > 0,
        ]);

        // Same rows, order, labels and commands as `bun run doctor` (src/lib/setup-checklist.ts).
        // The Worker cannot see NodeWarden, so drift between the two only shows in the CLI.
        const readiness: Array<SetupCheck> = orderChecks([
          setupCheck(
            "email-otp",
            emailOtpEnabled ? "ok" : "missing",
            EMAIL_OTP_DETAIL[emailOtpEnabled ? "on" : "off"],
          ),
          setupCheck(
            "core-secrets",
            core.status,
            core.status === "ok"
              ? "Set on Worker"
              : `Missing on Worker: ${core.missing.join(", ")}`,
          ),
          setupCheck(
            "turnstile",
            turnstileEnabled ? "ok" : "missing",
            turnstileEnabled ? "Set on Worker · enabled on /sign-in" : "Not configured yet",
          ),
          providerCheck(google),
          providerCheck(apple),
          // The canonical MCP client (not just any staff-only client): open/disabled are warnings.
          setupCheck(
            "mcp",
            mcpClient === "ok" ? "ok" : mcpClient === "missing" ? "missing" : "warn",
            MCP_CLIENT_DETAIL[mcpClient],
            mcpClient === "missing" ? undefined : "bun run admin clients list",
          ),
        ]);

        return {
          issuer: REMY_ID_ISSUER,
          origins: ORIGINS,
          vaultFolder: REMY_ID_VAULT_FOLDER,
          emailOtpEnabled,
          turnstileEnabled,
          adminEmail,
          readiness,
          progress: setupProgress(readiness),
          nextAction: pickNextAction(readiness),
          mcp: {
            url: REMY_ID_MCP_URL,
            metadataUrl: REMY_ID_MCP_METADATA_URL,
            authMode: "oauth2_admin",
            tools: [...MCP_TOOL_NAMES],
            clientRegistered: mcpClient !== "missing",
            clientId: REMY_ID_MCP_CLIENT_ID,
            clientState: mcpClient,
            redirectUris: [...REMY_ID_MCP_REDIRECT_URIS],
            claudeCodeCommand: REMY_ID_MCP_CLAUDE_CODE_COMMAND,
          },
          providers: [google, apple],
          apps: staff ? await appsSummary(context.env, context.request?.url) : null,
        };
      }),
      remove: setupRemove,
      restore: setupRestore,
    },
  }),
);
