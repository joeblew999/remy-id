// oRPC router implementation for remy-id.
// Returns live readiness flags + canonical URLs/steps for Google and Apple setup.
// Never returns secret values over HTTP — only key names and booleans.
import { implement } from "@orpc/server";
import { contract } from "../contract";
import type { ChecklistItem, ProviderSetup } from "../contract";
import { isAdminEmail } from "../lib/admin";
import {
  REMY_ID_APP_NAME,
  REMY_ID_CLIENT_NAME,
  REMY_ID_ISSUER,
  REMY_ID_ORIGINS,
  REMY_ID_VAULT_FOLDER,
  hasNonEmptyStringProp,
  providerDomains,
  providerRedirectUris,
  providerSecretNames,
} from "../lib/setup-spec";

const ORIGINS = [...REMY_ID_ORIGINS];
const DOMAINS = providerDomains();

export interface RpcContext {
  userEmail: string | null;
  env: unknown;
}

async function readEnvFlag(env: unknown, key: string): Promise<boolean> {
  if (hasNonEmptyStringProp(env, key)) {
    return true;
  }
  try {
    const { env: voidEnv } = await import("void/env");
    return hasNonEmptyStringProp(voidEnv, key);
  } catch {
    return false;
  }
}

function resolveProviderState(
  hasId: boolean,
  hasSecret: boolean,
  secretNames: [string, string],
): { state: ProviderSetup["state"]; configuredKeys: Array<string>; missingKeys: Array<string> } {
  const configuredKeys: Array<string> = [];
  const missingKeys: Array<string> = [];
  if (hasId) {
    configuredKeys.push(secretNames[0]);
  } else {
    missingKeys.push(secretNames[0]);
  }
  if (hasSecret) {
    configuredKeys.push(secretNames[1]);
  } else {
    missingKeys.push(secretNames[1]);
  }
  const state: ProviderSetup["state"] =
    hasId && hasSecret ? "enabled" : configuredKeys.length > 0 ? "partial" : "not_configured";
  return { state, configuredKeys, missingKeys };
}

function buildGoogleProvider(
  hasId: boolean,
  hasSecret: boolean,
  adminEmail: string | null,
): ProviderSetup {
  const secretNames = providerSecretNames("google");
  const redirectUris = providerRedirectUris("google");
  const { state, configuredKeys, missingKeys } = resolveProviderState(
    hasId,
    hasSecret,
    secretNames,
  );
  return {
    id: "google",
    name: "Google Sign-In",
    state,
    vaultFolder: REMY_ID_VAULT_FOLDER,
    secretNames,
    configuredKeys,
    missingKeys,
    callbackUrl: redirectUris[0],
    setupCommand: "bun run setup:google -- --sync",
    openCommand: "bun run setup:google:open",
    steps: [
      {
        id: "google-project",
        number: "01",
        title: "Create a dedicated Google Cloud project",
        description:
          "Keep Remy ID in its own project so consent screen branding and secret rotation stay isolated from other apps.",
        actionLabel: "Open Google Cloud",
        actionUrl: "https://console.cloud.google.com/projectcreate",
        fields: [{ label: "Project name", value: REMY_ID_APP_NAME }],
      },
      {
        id: "google-branding",
        number: "02",
        title: "Configure OAuth branding",
        description:
          "Choose External audience when prompted, then fill in the app name and your support/developer email.",
        actionLabel: "Open Branding",
        actionUrl: "https://console.cloud.google.com/auth/branding",
        fields: [
          { label: "App name", value: REMY_ID_APP_NAME },
          ...(adminEmail ? [{ label: "Support email", value: adminEmail }] : []),
        ],
      },
      {
        id: "google-client",
        number: "03",
        title: "Create a Web OAuth client",
        description: "Choose application type Web application and name it below.",
        actionLabel: "Create Client",
        actionUrl: "https://console.cloud.google.com/auth/clients/create",
        fields: [{ label: "Client name", value: REMY_ID_CLIENT_NAME }],
      },
      {
        id: "google-uris",
        number: "04",
        title: "Add origins & redirect URIs",
        description:
          "Paste both origins under Authorized JavaScript origins and both callback URLs under Authorized redirect URIs, then click Create.",
        actionLabel: null,
        actionUrl: null,
        fields: [
          ...ORIGINS.map((value, idx) => ({ label: `Origin ${idx + 1}`, value })),
          ...redirectUris.map((value, idx) => ({ label: `Redirect ${idx + 1}`, value })),
        ],
      },
      {
        id: "google-cli",
        number: "05",
        title: "Save secrets via CLI (NodeWarden + Worker)",
        description: `Stores ${secretNames.join(" and ")} in NodeWarden (${REMY_ID_VAULT_FOLDER}) and syncs them to Cloudflare. Never paste secrets into the browser.`,
        actionLabel: null,
        actionUrl: null,
        fields: [
          { label: "Guided CLI", value: "bun run setup:google -- --sync" },
          { label: "Update URLs", value: "bun run setup:google:open" },
          { label: "Verify live", value: "bun run smoke" },
        ],
      },
    ],
  };
}

function buildAppleProvider(hasId: boolean, hasSecret: boolean): ProviderSetup {
  const secretNames = providerSecretNames("apple");
  const redirectUris = providerRedirectUris("apple");
  const { state, configuredKeys, missingKeys } = resolveProviderState(
    hasId,
    hasSecret,
    secretNames,
  );
  return {
    id: "apple",
    name: "Sign in with Apple",
    state,
    vaultFolder: REMY_ID_VAULT_FOLDER,
    secretNames,
    configuredKeys,
    missingKeys,
    callbackUrl: redirectUris[0],
    setupCommand: "bun run setup:apple -- --sync",
    openCommand: "bun run setup:apple:open",
    steps: [
      {
        id: "apple-service-id",
        number: "01",
        title: "Register a Services ID in Apple Developer",
        description:
          "Create a Services ID for Remy ID, enable Sign in with Apple, and use the identifier value as APPLE_CLIENT_ID.",
        actionLabel: "Apple Developer",
        actionUrl: "https://developer.apple.com/account/resources/identifiers/list/serviceId",
        fields: [{ label: "Description", value: REMY_ID_APP_NAME }],
      },
      {
        id: "apple-uris",
        number: "02",
        title: "Configure Domains & Return URLs",
        description:
          "Inside Sign in with Apple settings for your Services ID, register both domains and both return URLs below.",
        actionLabel: null,
        actionUrl: null,
        fields: [
          ...DOMAINS.map((value, idx) => ({ label: `Domain ${idx + 1}`, value })),
          ...redirectUris.map((value, idx) => ({ label: `Return URL ${idx + 1}`, value })),
        ],
      },
      {
        id: "apple-key",
        number: "03",
        title: "Create a Sign in with Apple key & JWT secret",
        description:
          "Create a private key (.p8) with Sign in with Apple enabled, then generate the client secret JWT for APPLE_CLIENT_SECRET (Apple caps lifetime at 6 months).",
        actionLabel: "Apple Keys",
        actionUrl: "https://developer.apple.com/account/resources/authkeys/list",
        fields: [{ label: "Key name", value: `${REMY_ID_APP_NAME} OAuth` }],
      },
      {
        id: "apple-cli",
        number: "04",
        title: "Save secrets via CLI (NodeWarden + Worker)",
        description: `Stores ${secretNames.join(" and ")} in NodeWarden (${REMY_ID_VAULT_FOLDER}) and syncs them to Cloudflare. Never paste secrets into the browser.`,
        actionLabel: null,
        actionUrl: null,
        fields: [
          { label: "Guided CLI", value: "bun run setup:apple -- --sync" },
          { label: "Update URLs", value: "bun run setup:apple:open" },
          { label: "Verify live", value: "bun run smoke" },
        ],
      },
    ],
  };
}

const os = implement(contract).$context<RpcContext>();

export const router = os.router({
  setup: {
    status: os.setup.status.handler(async ({ context }) => {
      const [turnstileEnabled, googleId, googleSecret, appleId, appleSecret, staff] =
        await Promise.all([
          readEnvFlag(context.env, "TURNSTILE_SITE_KEY"),
          readEnvFlag(context.env, "GOOGLE_CLIENT_ID"),
          readEnvFlag(context.env, "GOOGLE_CLIENT_SECRET"),
          readEnvFlag(context.env, "APPLE_CLIENT_ID"),
          readEnvFlag(context.env, "APPLE_CLIENT_SECRET"),
          context.userEmail ? isAdminEmail(context.userEmail) : Promise.resolve(false),
        ]);
      const adminEmail = staff ? context.userEmail : null;
      const google = buildGoogleProvider(googleId, googleSecret, adminEmail);
      const apple = buildAppleProvider(appleId, appleSecret);

      const readiness: Array<ChecklistItem> = [
        {
          id: "email-otp",
          label: "Email OTP",
          done: true,
          detail: "Always enabled (6-digit passwordless sign-in)",
        },
        {
          id: "turnstile",
          label: "Turnstile bot check",
          done: turnstileEnabled,
          detail: turnstileEnabled ? "Enabled on /sign-in" : "Run: bun run setup:turnstile",
        },
        {
          id: "google",
          label: "Google Sign-In",
          done: google.state === "enabled",
          detail:
            google.state === "enabled"
              ? "Enabled"
              : google.state === "partial"
                ? `Partial — missing ${google.missingKeys.join(", ")}`
                : "Not configured — run: bun run setup:google -- --sync",
        },
        {
          id: "apple",
          label: "Sign in with Apple",
          done: apple.state === "enabled",
          detail:
            apple.state === "enabled"
              ? "Enabled"
              : apple.state === "partial"
                ? `Partial — missing ${apple.missingKeys.join(", ")}`
                : "Optional — run: bun run setup:apple -- --sync",
        },
      ];

      return {
        issuer: REMY_ID_ISSUER,
        origins: ORIGINS,
        vaultFolder: REMY_ID_VAULT_FOLDER,
        emailOtpEnabled: true,
        turnstileEnabled,
        adminEmail,
        readiness,
        progress: {
          completed: readiness.filter((item) => item.done).length,
          total: readiness.length,
        },
        providers: [google, apple],
      };
    }),
  },
});
