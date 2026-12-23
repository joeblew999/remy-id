// oRPC router implementation for remy-id.
// Returns live readiness flags + canonical URLs/steps + safe public metadata for Google, Apple, and MCP.
// Never returns secret values over HTTP — only key names, booleans, public GCP project prefix, and JWT expiry.
import { implement } from "@orpc/server";
import { contract } from "../contract";
import type { ChecklistItem, NextAction, ProviderSetup } from "../contract";
import { isAdminEmail } from "../lib/admin";
import type { D1DatabaseLike, RemyIdEnv } from "../lib/admin";
import { getClientPolicyMap } from "../lib/policy";
import {
  APPLE_JWT_WARN_DAYS,
  REMY_ID_APP_NAME,
  REMY_ID_CLIENT_NAME,
  REMY_ID_ISSUER,
  REMY_ID_MCP_METADATA_URL,
  REMY_ID_MCP_URL,
  REMY_ID_ORIGINS,
  REMY_ID_VAULT_FOLDER,
  decodeJwtExp,
  parseGcpProjectNumber,
  providerDomains,
  providerRedirectUris,
  providerSecretNames,
  readStringProp,
} from "../lib/setup-spec";

const ORIGINS = [...REMY_ID_ORIGINS];
const DOMAINS = providerDomains();
const MCP_TOOLS = ["setup_status"];

export interface RpcContext {
  userEmail: string | null;
  env: unknown;
}

function readEnvValue(env: unknown, key: string): string {
  return readStringProp(env, key);
}

async function hasStaffOnlyOAuthClient(env: unknown): Promise<boolean> {
  const db = (env as { DB?: D1DatabaseLike } | undefined)?.DB;
  if (!db) {
    return false;
  }
  try {
    const policyMap = await getClientPolicyMap(db);
    for (const staffOnly of policyMap.values()) {
      if (staffOnly) {
        return true;
      }
    }
    return false;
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
  clientId: string,
  hasSecret: boolean,
  adminEmail: string | null,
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
    state === "enabled" && hasId && !clientId.endsWith(".apps.googleusercontent.com")
      ? "GOOGLE_CLIENT_ID does not end with .apps.googleusercontent.com — double-check the value."
      : null;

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
          { label: "Run setup", value: "bun run setup google" },
          { label: "Check drift", value: "bun run doctor" },
        ],
      },
    ],
  };
}

function buildAppleProvider(hasId: boolean, clientSecret: string): ProviderSetup {
  const secretNames = providerSecretNames("apple");
  const redirectUris = providerRedirectUris("apple");
  const hasSecret = clientSecret.length > 0;
  const { state, configuredKeys, missingKeys } = resolveProviderState(
    hasId,
    hasSecret,
    secretNames,
  );

  const expMs = hasSecret ? decodeJwtExp(clientSecret) : null;
  let hint: string | null = null;
  let warning: string | null = null;
  if (expMs !== null) {
    const daysLeft = Math.floor((expMs - Date.now()) / 86_400_000);
    if (daysLeft < 0) {
      hint = `JWT expired ${Math.abs(daysLeft)}d ago`;
      warning =
        "APPLE_CLIENT_SECRET JWT has expired — run `bun run setup apple -- --wizard` to rotate it.";
    } else {
      hint = `JWT expires in ${daysLeft}d`;
      if (daysLeft <= APPLE_JWT_WARN_DAYS) {
        warning = `APPLE_CLIENT_SECRET JWT expires in ${daysLeft} days — rotate it soon with \`bun run setup apple -- --wizard\`.`;
      }
    }
  } else if (state === "enabled") {
    warning = "APPLE_CLIENT_SECRET does not look like a signed JWT (expected ES256 client secret).";
  }

  return {
    id: "apple",
    name: "Sign in with Apple",
    required: false,
    state,
    vaultFolder: REMY_ID_VAULT_FOLDER,
    secretNames,
    configuredKeys,
    missingKeys,
    hint,
    warning,
    callbackUrl: redirectUris[0],
    setupCommand: "bun run setup apple",
    openCommand: "bun run setup apple -- --open",
    steps: [
      {
        id: "apple-service-id",
        number: "01",
        title: "Register a Services ID in Apple Developer",
        description:
          "Create a Services ID for Remy ID, enable Sign in with Apple, and note its identifier as APPLE_CLIENT_ID.",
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
        title: "Download a Sign in with Apple key (.p8)",
        description:
          "Create a private key with Sign in with Apple enabled and download the .p8 file. Note your Team ID and Key ID — the CLI generates the ES256 JWT locally.",
        actionLabel: "Apple Keys",
        actionUrl: "https://developer.apple.com/account/resources/authkeys/list",
        fields: [{ label: "Key name", value: `${REMY_ID_APP_NAME} OAuth` }],
      },
      {
        id: "apple-cli",
        number: "04",
        title: "Generate JWT & save secrets via CLI",
        description: `Builds the 180-day ES256 JWT locally from your .p8 file, stores ${secretNames.join(" and ")} in NodeWarden (${REMY_ID_VAULT_FOLDER}), and syncs to Cloudflare.`,
        actionLabel: null,
        actionUrl: null,
        fields: [
          { label: "Run setup", value: "bun run setup apple" },
          { label: "Check drift", value: "bun run doctor" },
        ],
      },
    ],
  };
}

function computeNextAction(
  turnstileEnabled: boolean,
  google: ProviderSetup,
  apple: ProviderSetup,
): NextAction | null {
  if (!turnstileEnabled) {
    return {
      title: "Enable Turnstile bot protection",
      reason: "Required to protect passwordless email code requests on /sign-in.",
      command: "bun run setup turnstile",
    };
  }
  if (apple.warning && apple.state === "enabled") {
    return {
      title: "Rotate Apple Sign-In secret",
      reason: apple.warning,
      command: "bun run setup apple -- --wizard",
    };
  }
  if (google.state === "partial") {
    return {
      title: "Finish Google Sign-In setup",
      reason: `Missing ${google.missingKeys.join(", ")}.`,
      command: "bun run setup google",
    };
  }
  if (apple.state === "partial") {
    return {
      title: "Finish Sign in with Apple setup",
      reason: `Missing ${apple.missingKeys.join(", ")}.`,
      command: "bun run setup apple",
    };
  }
  if (google.state === "not_configured") {
    return {
      title: "Connect Google Sign-In (optional)",
      reason: "Adds one-tap Google login alongside email codes.",
      command: "bun run setup google",
    };
  }
  if (apple.state === "not_configured") {
    return {
      title: "Connect Sign in with Apple (optional)",
      reason: "Adds Sign in with Apple with local .p8 → ES256 JWT generation.",
      command: "bun run setup apple",
    };
  }
  return null;
}

const os = implement(contract).$context<RpcContext>();

export const router = os.router({
  setup: {
    status: os.setup.status.handler(async ({ context }) => {
      const turnstileSiteKey = readEnvValue(context.env, "TURNSTILE_SITE_KEY");
      const googleId = readEnvValue(context.env, "GOOGLE_CLIENT_ID");
      const googleSecret = readEnvValue(context.env, "GOOGLE_CLIENT_SECRET");
      const appleId = readEnvValue(context.env, "APPLE_CLIENT_ID");
      const appleSecret = readEnvValue(context.env, "APPLE_CLIENT_SECRET");
      const [staff, clientRegistered] = await Promise.all([
        context.userEmail
          ? isAdminEmail(context.userEmail, context.env as RemyIdEnv | undefined)
          : Promise.resolve(false),
        hasStaffOnlyOAuthClient(context.env),
      ]);
      const turnstileEnabled = turnstileSiteKey.length > 0;
      const adminEmail = staff ? context.userEmail : null;
      const google = buildGoogleProvider(googleId, googleSecret.length > 0, adminEmail);
      const apple = buildAppleProvider(appleId.length > 0, appleSecret);

      const readiness: Array<ChecklistItem> = [
        {
          id: "email-otp",
          label: "Email OTP",
          tier: "required",
          done: true,
          detail: "Always enabled (6-digit passwordless sign-in)",
          command: null,
        },
        {
          id: "turnstile",
          label: "Turnstile bot check",
          tier: "required",
          done: turnstileEnabled,
          detail: turnstileEnabled ? "Enabled on /sign-in" : "Not configured yet",
          command: turnstileEnabled ? null : "bun run setup turnstile",
        },
        {
          id: "google",
          label: "Google Sign-In",
          tier: "optional",
          done: google.state === "enabled",
          detail:
            google.state === "enabled"
              ? google.hint
                ? `Enabled · ${google.hint}`
                : "Enabled"
              : google.state === "partial"
                ? `Partial — missing ${google.missingKeys.join(", ")}`
                : "Not configured",
          command: google.state === "enabled" ? null : "bun run setup google",
        },
        {
          id: "apple",
          label: "Sign in with Apple",
          tier: "optional",
          done: apple.state === "enabled",
          detail:
            apple.state === "enabled"
              ? apple.hint
                ? `Enabled · ${apple.hint}`
                : "Enabled"
              : apple.state === "partial"
                ? `Partial — missing ${apple.missingKeys.join(", ")}`
                : "Not configured",
          command: apple.state === "enabled" ? null : "bun run setup apple",
        },
        {
          id: "mcp",
          label: "MCP OAuth client",
          tier: "optional",
          done: clientRegistered,
          detail: clientRegistered
            ? "Staff-only OAuth client registered for /api/mcp"
            : "Create a staff-only OAuth client in /admin/clients to connect Gemini, Claude, or Cursor",
          command: clientRegistered ? null : "bun run setup mcp",
        },
      ];

      const requiredItems = readiness.filter((item) => item.tier === "required");
      const optionalSocialItems = readiness.filter(
        (item) => item.tier === "optional" && item.id !== "mcp",
      );

      return {
        issuer: REMY_ID_ISSUER,
        origins: ORIGINS,
        vaultFolder: REMY_ID_VAULT_FOLDER,
        emailOtpEnabled: true,
        turnstileEnabled,
        adminEmail,
        readiness,
        progress: {
          requiredCompleted: requiredItems.filter((item) => item.done).length,
          requiredTotal: requiredItems.length,
          optionalCompleted: optionalSocialItems.filter((item) => item.done).length,
          optionalTotal: optionalSocialItems.length,
        },
        nextAction: computeNextAction(turnstileEnabled, google, apple),
        mcp: {
          url: REMY_ID_MCP_URL,
          metadataUrl: REMY_ID_MCP_METADATA_URL,
          authMode: "oauth2_admin",
          tools: MCP_TOOLS,
          clientRegistered,
        },
        providers: [google, apple],
      };
    }),
  },
});
