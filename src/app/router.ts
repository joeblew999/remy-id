// oRPC router implementation for remy-id.
// Returns live readiness flags + canonical URLs/steps for Google (and future Apple) setup.
// Never returns secret values over HTTP.
import { implement } from "@orpc/server";
import { contract } from "../contract";
import type { ProviderSetup } from "../contract";
import { isAdminEmail } from "../lib/admin";
import {
  REMY_ID_APP_NAME,
  REMY_ID_CLIENT_NAME,
  REMY_ID_ISSUER,
  REMY_ID_ORIGINS,
  REMY_ID_VAULT_FOLDER,
  hasNonEmptyStringProp,
  providerRedirectUris,
} from "../lib/setup-spec";

const VAULT_FOLDER = REMY_ID_VAULT_FOLDER;
const ORIGINS = [...REMY_ID_ORIGINS];
const ISSUER = REMY_ID_ISSUER;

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

function buildGoogleProvider(configured: boolean, adminEmail: string | null): ProviderSetup {
  const redirectUris = providerRedirectUris("google");
  return {
    id: "google",
    name: "Google Sign-In",
    state: configured ? "enabled" : "not_configured",
    vaultFolder: VAULT_FOLDER,
    secretNames: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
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
        description:
          `Stores GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in NodeWarden (${VAULT_FOLDER}) and syncs them to Cloudflare. Never paste secrets into the browser.`,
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

function buildAppleProvider(): ProviderSetup {
  const redirectUris = providerRedirectUris("apple");
  return {
    id: "apple",
    name: "Sign in with Apple",
    state: "planned",
    vaultFolder: VAULT_FOLDER,
    secretNames: ["APPLE_CLIENT_ID", "APPLE_CLIENT_SECRET"],
    callbackUrl: redirectUris[0],
    setupCommand: null,
    openCommand: null,
    steps: [
      {
        id: "apple-service-id",
        number: "01",
        title: "Register a Services ID in Apple Developer",
        description:
          "When you're ready to enable Apple sign-in, create a Services ID for Remy ID, enable Sign in with Apple, and register these domains and return URLs.",
        actionLabel: "Apple Developer",
        actionUrl: "https://developer.apple.com/account/resources/identifiers/list/serviceId",
        fields: [
          ...ORIGINS.map((o, idx) => ({ label: `Domain ${idx + 1}`, value: new URL(o).host })),
          ...redirectUris.map((value, idx) => ({ label: `Return URL ${idx + 1}`, value })),
        ],
      },
    ],
  };
}

const os = implement(contract).$context<RpcContext>();

export const router = os.router({
  setup: {
    status: os.setup.status.handler(async ({ context }) => {
      const [turnstileEnabled, googleId, googleSecret, staff] = await Promise.all([
        readEnvFlag(context.env, "TURNSTILE_SITE_KEY"),
        readEnvFlag(context.env, "GOOGLE_CLIENT_ID"),
        readEnvFlag(context.env, "GOOGLE_CLIENT_SECRET"),
        context.userEmail ? isAdminEmail(context.userEmail) : Promise.resolve(false),
      ]);
      const adminEmail = staff ? context.userEmail : null;
      return {
        issuer: ISSUER,
        origins: ORIGINS,
        vaultFolder: VAULT_FOLDER,
        emailOtpEnabled: true,
        turnstileEnabled,
        adminEmail,
        providers: [
          buildGoogleProvider(googleId && googleSecret, adminEmail),
          buildAppleProvider(),
        ],
      };
    }),
  },
});
