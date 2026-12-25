// oRPC router implementation for remy-id: every router is built on the shared `os` (src/app/rpc.ts,
// which enforces each procedure's access rule) and assembled here.
// setup.status returns live readiness flags + canonical URLs/steps + safe public metadata for Google,
// Apple, and MCP; callers holding setup:read get the full (staff) view.
// Never returns secret values over HTTP — only key names, booleans, the public GCP project prefix and
// the Apple key's public thumbprint.
import type { ProviderSetup } from "../contract";
import { credentialEmail } from "../lib/access";
import { ACCESS_WORKER_NAMES, accessSwitch } from "../lib/admin-access";
import {
  ALERT_WEBHOOK_NAMES,
  alertWebhookHost,
  alertWebhookUrlProblem,
} from "../lib/alert-webhook-spec";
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
import { cliClientState } from "../lib/setup-cli";
import { MCP_CLIENT_DETAIL, mcpClientState } from "../lib/setup-mcp";
import { docsTryClientState, docsTryExpectedRedirects } from "../lib/docs-try";
import {
  appleGuide,
  googleGuide,
  probeGoogleSetup,
  removalGuide,
  toNumberedSteps,
} from "../lib/setup-providers";
import {
  DOCS_TRY_CLIENT_ID,
  DOCS_TRY_DETAIL,
  REMY_ID_MCP_CLIENT_ID,
  REMY_ID_MCP_REDIRECT_URIS,
  cliClientDetail,
  cliClientId,
  parseGcpProjectNumber,
  providerRedirectUris,
  providerSecretNames,
  readStringProp,
  siteCommand,
} from "../lib/setup-spec";
import type { RemyIdSite } from "../lib/setup-spec";
import { requestSite } from "../lib/worker-site";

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
  site: RemyIdSite,
  clientId: string,
  hasSecret: boolean,
  adminEmail: string | null,
  probeWarning: string | null = null,
  /** Staff only: which client the removal steps should delete (public, but kept off the anonymous view). */
  removeClientId: string | null = null,
): ProviderSetup {
  const secretNames = providerSecretNames("google");
  const redirectUris = providerRedirectUris("google", site);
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
    vaultFolder: site.vaultFolder,
    secretsStore: site.secretsStore,
    secretNames,
    configuredKeys,
    missingKeys,
    hint,
    warning,
    callbackUrl: redirectUris[0],
    setupCommand: siteCommand(site, "bun run setup google"),
    openCommand: siteCommand(site, "bun run setup google -- --open"),
    steps: toNumberedSteps(googleGuide(site, { contactEmail: adminEmail })),
    removeSteps: toNumberedSteps(removalGuide(site, "google", { clientId: removeClientId })),
  };
}

/**
 * Apple's card: which of its four values are set (src/lib/apple-setup.ts), and for staff whether
 * Apple accepts them (the same probe as `bun run doctor`). `removeServicesId`: staff only.
 */
function buildAppleProvider(
  site: RemyIdSite,
  facts: AppleSetupFacts,
  health: AppleSetupHealth,
  removeServicesId: string | null = null,
): ProviderSetup {
  return {
    id: "apple",
    name: "Sign in with Apple",
    required: false,
    state: facts.state,
    vaultFolder: site.vaultFolder,
    secretsStore: site.secretsStore,
    secretNames: providerSecretNames("apple"),
    configuredKeys: facts.configuredKeys,
    missingKeys: facts.missingKeys,
    hint: health.detail,
    warning: health.warning,
    callbackUrl: providerRedirectUris("apple", site)[0],
    setupCommand: siteCommand(site, "bun run setup apple"),
    openCommand: siteCommand(site, "bun run setup apple -- --open"),
    steps: toNumberedSteps(appleGuide(site)),
    removeSteps: toNumberedSteps(removalGuide(site, "apple", { clientId: removeServicesId })),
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

/**
 * Cloudflare Access's row (plans/admin-access.md): which of its three values the Worker holds. The
 * Access application, policies and service token live in Cloudflare, which only `bun run doctor`
 * asks (with the Shared Cloudflare token); the Worker holds no token for Access.
 */
function accessCheck(env: unknown): SetupCheck {
  const values = Object.fromEntries(
    ACCESS_WORKER_NAMES.map((name) => [name, readEnvValue(env, name)]),
  );
  const missing = ACCESS_WORKER_NAMES.filter((name) => !values[name]);
  if (missing.length === ACCESS_WORKER_NAMES.length) {
    return setupCheck(
      "access",
      "missing",
      "Not configured yet: staff pages rely on Remy ID's sign-in alone",
    );
  }
  const access = accessSwitch(values);
  if (missing.length > 0 || access.kind !== "on") {
    return setupCheck(
      "access",
      "drifted",
      access.kind === "broken"
        ? `Set on Worker, but ${access.reason}: staff pages answer 503`
        : `Incomplete on Worker: missing ${missing.join(", ")}`,
    );
  }
  return setupCheck(
    "access",
    "ok",
    `Set on Worker · staff pages and procedures checked against ${new URL(access.config.teamDomain).host}`,
  );
}

/**
 * The alert webhook's row (src/lib/alert-webhook-spec.ts): its URL and signing secret on the Worker.
 * The receiver's host only in the staff view; the secrets store's copy only `bun run doctor` sees.
 */
function alertsCheck(env: unknown, staff: boolean): SetupCheck {
  const [urlName, secretName] = ALERT_WEBHOOK_NAMES;
  const url = readEnvValue(env, urlName);
  const pair = pairStatus(ALERT_WEBHOOK_NAMES, [
    url.length > 0,
    readEnvValue(env, secretName).length > 0,
  ]);
  if (pair.status === "missing") {
    return setupCheck("alerts", "missing", "Not configured yet: health alerts go by email only");
  }
  if (pair.status !== "ok") {
    return setupCheck(
      "alerts",
      "drifted",
      `Incomplete on Worker: missing ${pair.missing.join(", ")}`,
    );
  }
  const problem = alertWebhookUrlProblem(url);
  if (problem) {
    return setupCheck(
      "alerts",
      "warn",
      `Set on Worker, but unusable: ${problem}`,
      "bun run setup alerts -- --webhook <url>",
    );
  }
  return setupCheck(
    "alerts",
    "ok",
    `Set on Worker · health alerts also go to ${staff ? alertWebhookHost(url) : "the webhook"}, signed`,
  );
}

/** A row's commands as a person types them for this site's target (`-- --target staging`). */
function forSite(site: RemyIdSite, row: SetupCheck): SetupCheck {
  return {
    ...row,
    command: row.command ? siteCommand(site, row.command) : null,
    removeCommand: row.removeCommand ? siteCommand(site, row.removeCommand) : null,
  };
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
    return {
      ...summary,
      page: adminArea("apps").page,
      command: siteCommand(requestSite(requestUrl, env), `${APP_COMMAND} list`),
    };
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
        // The target this Worker answers for (production, or staging on staging's hosts): its
        // URLs, vault folder and the `--target` its terminal commands need.
        const site = requestSite(context.request?.url, context.env);
        const turnstileSiteKey = readEnvValue(context.env, "TURNSTILE_SITE_KEY");
        const googleId = readEnvValue(context.env, "GOOGLE_CLIENT_ID");
        const googleSecret = readEnvValue(context.env, "GOOGLE_CLIENT_SECRET");
        const appleFacts = await appleSetupFacts(context.env, await registryAppleBundleIds());
        // emailOtpEnabled: an admin can switch email codes off (setup.remove) and on (setup.restore).
        // The full (staff) view: setup:read (staff sessions, the signed CLI, MCP tokens with it).
        const staff = context.access.scopes.has("setup:read");
        const [mcpClient, cliClient, emailOtpEnabled, docsTry] = await Promise.all([
          mcpClientState(),
          cliClientState(site),
          isEmailOtpEnabled(),
          docsTryClientState(docsTryExpectedRedirects(site, context.request?.url)),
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
            ? await probeGoogleSetup(
                googleId,
                googleSecret,
                providerRedirectUris("google", site)[0],
              )
            : null;
        const google = buildGoogleProvider(
          site,
          googleId,
          googleSecret.length > 0,
          contactEmail,
          googleProbe,
          staff ? googleId : null,
        );
        // Apple: Services ID + return URL (authorize page), a client secret minted from the key, and
        // each app's bundle ID. Staff only, like Google's.
        const appleHealth = await appleSetupHealth(appleFacts, {
          redirectUri: providerRedirectUris("apple", site)[0],
          probe: staff,
        });
        const apple = buildAppleProvider(
          site,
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
        // The Worker cannot see the secrets store, so drift between the two only shows in the CLI.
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
            mcpClient === "missing" || mcpClient === "confidential"
              ? undefined
              : "bun run admin clients list",
          ),
          // The command line's sign-in client (`<worker>-cli`): drifted until setup leaves it so.
          setupCheck(
            "cli",
            cliClient === "ok"
              ? "ok"
              : cliClient === "missing"
                ? "missing"
                : cliClient === "disabled"
                  ? "warn"
                  : "drifted",
            cliClientDetail(cliClientId(site.target), cliClient),
            cliClient === "disabled" ? "bun run admin clients list" : undefined,
          ),
          accessCheck(context.env),
          // The /docs/try page's public client: disabled is a warning (staff's switch).
          setupCheck(
            "docs-try",
            docsTry === "ok" ? "ok" : docsTry === "missing" ? "missing" : "warn",
            DOCS_TRY_DETAIL[docsTry],
            docsTry === "disabled"
              ? `bun run admin clients enable ${DOCS_TRY_CLIENT_ID}`
              : undefined,
          ),
          alertsCheck(context.env, staff),
        ]).map((row) => forSite(site, row));

        return {
          issuer: site.issuer,
          origins: [...site.origins],
          vaultFolder: site.vaultFolder,
          secretsStore: site.secretsStore,
          emailOtpEnabled,
          turnstileEnabled,
          adminEmail,
          readiness,
          progress: setupProgress(readiness),
          nextAction: pickNextAction(readiness),
          mcp: {
            url: site.mcpUrl,
            metadataUrl: site.mcpMetadataUrl,
            authMode: "oauth2_admin",
            tools: [...MCP_TOOL_NAMES],
            clientRegistered: mcpClient !== "missing",
            clientId: REMY_ID_MCP_CLIENT_ID,
            clientState: mcpClient,
            redirectUris: [...REMY_ID_MCP_REDIRECT_URIS],
            claudeCodeCommand: site.mcpClaudeCodeCommand,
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
