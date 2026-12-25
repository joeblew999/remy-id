// Single source of truth for the Google and Apple step-by-step guides, shared by:
//   - CLI wizards: `bun run setup google` / `bun run setup apple` (cli/setup-google.ts, cli/setup-apple.ts)
//   - Web:         /admin/setup "Steps" (via the oRPC `setup.status` handler in src/app/router.ts)
// Steps mirror the real consoles (checked against Google Auth Platform, Dec 2026). The CLI walks the same
// steps in the same order: it opens each actionUrl and copies each field to the clipboard one at a time;
// on the "save" step it prompts for the secrets instead (they never touch the browser).
// Removal guides (googleRemovalGuide, appleRemovalGuide) undo what the setup guides created in the
// provider's console, in the same shape: `bun run setup <item> -- --remove` walks them, and the Web
// Remove section and the `setup_remove` MCP tool hand them to a person or an agent with a browser.
import { DOCTOR_COMMAND, removeCommand, setupItem } from "./setup-checklist";
import type { SetupItemId } from "./setup-checklist";
import {
  REMY_ID_APP_NAME,
  authorizedDomains,
  parseGcpProjectNumber,
  providerDomains,
  providerRedirectUris,
  providerSecretNames,
  siteCommand,
} from "./setup-spec";
import type { RemyIdSite } from "./setup-spec";

export interface GuideField {
  label: string;
  value: string;
}

export interface GuideStep {
  id: string;
  title: string;
  description: string;
  actionLabel: string | null;
  actionUrl: string | null;
  fields: Array<GuideField>;
  /**
   * "browser": do it in the console. "save": the CLI prompts for the secrets here.
   * "remove": the CLI checks the console part took effect, then removes the secrets.
   */
  kind: "browser" | "save" | "remove";
}

/**
 * Default Google Cloud project ID for Remy ID (Google may append digits when creating it). One
 * project for every target; each target has an OAuth client of its own, named after its Worker.
 */
export const GOOGLE_PROJECT_ID_DEFAULT = "remy-id";
/** Days Google keeps a deleted OAuth client under "Restore deleted OAuth clients". */
export const GOOGLE_RESTORE_DAYS = 30;
/** Name of the Sign in with Apple key the Apple guide creates (and the removal guide revokes). */
export const APPLE_KEY_NAME = `${REMY_ID_APP_NAME} OAuth`;
const APPLE_SERVICES_IDS_URL =
  "https://developer.apple.com/account/resources/identifiers/list/serviceId";
const APPLE_APP_IDS_URL = "https://developer.apple.com/account/resources/identifiers/list/bundleId";
const APPLE_KEYS_URL = "https://developer.apple.com/account/resources/authkeys/list";

/**
 * Google Cloud "Clients" page. With a client ID it links by the ID's project number (the console
 * accepts it and redirects to the project), so it works even when Google appended digits to the ID.
 */
export function googleClientsUrl(opts: { projectId?: string; clientId?: string | null } = {}) {
  const project =
    opts.projectId?.trim() ||
    (opts.clientId ? parseGcpProjectNumber(opts.clientId) : null) ||
    GOOGLE_PROJECT_ID_DEFAULT;
  return `https://console.cloud.google.com/auth/clients?project=${encodeURIComponent(project)}`;
}

export function googleGuide(
  site: RemyIdSite,
  opts: {
    projectId?: string;
    contactEmail?: string | null;
  } = {},
): Array<GuideStep> {
  const project = encodeURIComponent(opts.projectId?.trim() || GOOGLE_PROJECT_ID_DEFAULT);
  const [idKey, secretKey] = providerSecretNames("google");
  const origins = [...site.origins];
  const redirects = providerRedirectUris("google", site);
  return [
    {
      id: "google-project",
      title: "Select or create the Google Cloud project",
      description: `Use a dedicated project (ID ${GOOGLE_PROJECT_ID_DEFAULT}) so branding and secrets stay separate from other apps. Skip creating it if it already exists; Google may append digits to a new project's ID.`,
      actionLabel: "Create project",
      actionUrl: "https://console.cloud.google.com/projectcreate",
      fields: [{ label: "Project name", value: REMY_ID_APP_NAME }],
      kind: "browser",
    },
    {
      id: "google-branding",
      title: "Configure Google Auth Platform",
      description:
        "Click Get started. App Information: enter the app name and pick your user support email from the list. Audience: External. Contact Information: your email. Finish: agree to the Google API Services User Data Policy, then Create. Already configured? Skip to the next step.",
      actionLabel: "Open Auth Platform",
      actionUrl: `https://console.cloud.google.com/auth/overview?project=${project}`,
      fields: [
        { label: "App name", value: REMY_ID_APP_NAME },
        ...(opts.contactEmail ? [{ label: "Contact email", value: opts.contactEmail }] : []),
      ],
      kind: "browser",
    },
    {
      id: "google-publish",
      title: "Add app links and domains, then publish",
      description:
        "On Branding, fill in the home page and privacy policy links, add every authorised domain, and Save. Then on Audience click Publish app and Confirm: while the app is in Testing, only listed test users can sign in (openid, email and profile need no verification).",
      actionLabel: "Open Branding",
      actionUrl: `https://console.cloud.google.com/auth/branding?project=${project}`,
      fields: [
        { label: "Home page", value: site.origin },
        {
          label: "Privacy policy",
          value:
            site.privacyUrl ??
            "your privacy policy's address (set privacyUrl in remy-id.instance.json)",
        },
        ...authorizedDomains(site).map((value, i) => ({
          label: `Authorised domain ${i + 1}`,
          value,
        })),
      ],
      kind: "browser",
    },
    {
      id: "google-client",
      title: "Create a Web application OAuth client",
      description:
        "Application type must be Web application (a Desktop app client cannot use these redirect URIs). Add both origins under Authorized JavaScript origins and both URLs under Authorized redirect URIs, then click Create.",
      actionLabel: "Create client",
      actionUrl: `https://console.cloud.google.com/auth/clients/create?project=${project}`,
      fields: [
        { label: "Name", value: site.clientName },
        ...origins.map((value, i) => ({ label: `JS origin ${i + 1}`, value })),
        ...redirects.map((value, i) => ({ label: `Redirect URI ${i + 1}`, value })),
      ],
      kind: "browser",
    },
    {
      id: "google-save",
      title: "Save the Client ID and secret from the terminal",
      description: `Google shows the client secret only once, in the "OAuth client created" dialog: click Download JSON there. Give the CLI that file (or paste the ID and secret): it stores ${idKey} and ${secretKey} in ${site.secretsStore.label} (${site.secretsStore.place}), syncs them to the Worker, and checks that Google accepts the redirect URI. Never paste secrets into the browser.`,
      actionLabel: null,
      actionUrl: null,
      fields: [
        {
          label: "Run setup",
          value: siteCommand(site, `${setupItem("google").command} -- --wizard`),
        },
        { label: "Check", value: siteCommand(site, DOCTOR_COMMAND) },
      ],
      kind: "save",
    },
  ];
}

/**
 * Sign in with Apple on the organisation team only (Apple user ids are team-scoped: never another
 * team). Remy ID's own primary App ID groups everything: the Services ID (web), the key, and later
 * each app's App ID, so no app is special and one notification URL covers them all.
 */
/** The operator's own reverse-DNS prefix, from its zone (`example.com` → `com.example`). */
function reverseDns(zone: string): string {
  return zone.split(".").reverse().join(".");
}

export function appleGuide(site: RemyIdSite): Array<GuideStep> {
  const [idKey, teamKey, keyIdKey, privateKey] = providerSecretNames("apple");
  const bundleId = `${reverseDns(site.target.zone)}.remyid`;
  const domains = providerDomains(site);
  const redirects = providerRedirectUris("apple", site);
  return [
    {
      id: "apple-app-id",
      title: "Register Remy ID's primary App ID",
      description: `On the organisation team only. In Identifiers, add an App ID (type App) for ${REMY_ID_APP_NAME} itself, with an explicit bundle ID such as ${bundleId} (it ships no app). Tick Sign in with Apple, click Configure, choose Enable as a primary App ID and set the Server-to-Server Notification Endpoint, then Continue and Register.`,
      actionLabel: "App IDs",
      actionUrl: APPLE_APP_IDS_URL,
      fields: [
        { label: "Description", value: REMY_ID_APP_NAME },
        { label: "Server-to-Server Notification Endpoint", value: site.appleNotificationsUrl },
      ],
      kind: "browser",
    },
    {
      id: "apple-service-id",
      title: "Register a Services ID",
      description: `Add a Services ID for ${REMY_ID_APP_NAME} (its identifier must differ from the App ID, for example ${bundleId}.web) and tick Sign in with Apple. Its identifier becomes ${idKey}.`,
      actionLabel: "Services IDs",
      actionUrl: APPLE_SERVICES_IDS_URL,
      fields: [{ label: "Description", value: REMY_ID_APP_NAME }],
      kind: "browser",
    },
    {
      id: "apple-uris",
      title: "Add domains and return URLs",
      description:
        "In the Services ID's Sign in with Apple settings, choose the primary App ID from the first step, register both domains and both return URLs, then Save and Continue.",
      actionLabel: null,
      actionUrl: null,
      fields: [
        ...domains.map((value, i) => ({ label: `Domain ${i + 1}`, value })),
        ...redirects.map((value, i) => ({ label: `Return URL ${i + 1}`, value })),
      ],
      kind: "browser",
    },
    {
      id: "apple-key",
      title: "Create and download a Sign in with Apple key (.p8)",
      description:
        "Add a key with Sign in with Apple ticked, configured for the primary App ID, and download AuthKey_<KEY_ID>.p8 (Apple allows one download). Note the Key ID, and the Team ID under Membership details.",
      actionLabel: "Keys",
      actionUrl: APPLE_KEYS_URL,
      fields: [{ label: "Key name", value: APPLE_KEY_NAME }],
      kind: "browser",
    },
    {
      id: "apple-save",
      title: "Import the key from the terminal",
      description: `The CLI asks for the Team ID, Key ID, the .p8 file and the Services ID, checks them (it shows only the key's thumbprint), stores ${idKey}, ${teamKey}, ${keyIdKey} and ${privateKey} in ${site.secretsStore.label} (${site.secretsStore.place}) and on the Worker, and asks Apple whether it accepts them. There is no client secret to rotate: Remy ID mints short-lived ones from the key.`,
      actionLabel: null,
      actionUrl: null,
      fields: [
        {
          label: "Run setup",
          value: siteCommand(site, `${setupItem("apple").command} -- --wizard`),
        },
        { label: "Check", value: siteCommand(site, DOCTOR_COMMAND) },
      ],
      kind: "save",
    },
  ];
}

// ── Removal: undo the console side of setup ─────────────────────────────────────
// Neither Google (standard OAuth clients) nor Apple (Services IDs, keys) has a public API for this,
// so removal works like setup: browser steps for a person or an agent signed in to the console,
// then the terminal, which confirms with the provider where it can and removes the secrets.

function removeStep(site: RemyIdSite, id: SetupItemId, description: string): GuideStep {
  const remove = removeCommand(id);
  return {
    id: `${id}-remove`,
    title: "Remove the secrets from the terminal",
    description,
    actionLabel: null,
    actionUrl: null,
    fields: [
      { label: "Run", value: remove ? siteCommand(site, remove) : "" },
      { label: "Check", value: siteCommand(site, DOCTOR_COMMAND) },
    ],
    kind: "remove",
  };
}

/** Deletes the Web client the Google guide created. `clientId`: the one to delete, when known. */
export function googleRemovalGuide(
  site: RemyIdSite,
  opts: { projectId?: string; clientId?: string | null } = {},
): Array<GuideStep> {
  const [idKey, secretKey] = providerSecretNames("google");
  const clientId = opts.clientId?.trim() || null;
  return [
    {
      id: "google-delete-client",
      title: "Delete the OAuth client in Google Cloud",
      description: `On Clients, find the ${site.clientName} client${clientId ? " with this Client ID" : ""}, click its Delete icon (the bin under Actions), click Delete, type DELETE when asked and click Delete again. Google keeps it under Restore deleted OAuth clients for about ${GOOGLE_RESTORE_DAYS} days. The project and Google Auth Platform (branding, audience) stay: setting up again reuses them.`,
      actionLabel: "Open Clients",
      actionUrl: googleClientsUrl({ projectId: opts.projectId, clientId }),
      fields: [
        { label: "Name", value: site.clientName },
        ...(clientId ? [{ label: "Client ID", value: clientId }] : []),
      ],
      kind: "browser",
    },
    removeStep(
      site,
      "google",
      `The CLI guides you through the step above (and skips it if Google already reports the client as deleted), checks with Google until it refuses the client, then removes ${idKey} and ${secretKey} from the Worker and ${site.secretsStore.label} (${site.secretsStore.place}).`,
    ),
  ];
}

/** Removes what the Apple guide created: the Services ID, the key, and the primary App ID's Sign in with Apple. */
export function appleRemovalGuide(
  site: RemyIdSite,
  opts: { servicesId?: string | null } = {},
): Array<GuideStep> {
  const servicesId = opts.servicesId?.trim() || null;
  return [
    {
      id: "apple-remove-service-id",
      title: "Remove the Services ID",
      description: `In Services IDs, open the ${REMY_ID_APP_NAME} Services ID${servicesId ? " with this identifier" : ""}, click Remove and confirm: web sign-in with Apple stops. To keep the identifier for later, untick Sign in with Apple and Save instead.`,
      actionLabel: "Services IDs",
      actionUrl: APPLE_SERVICES_IDS_URL,
      fields: [
        { label: "Description", value: REMY_ID_APP_NAME },
        ...(servicesId ? [{ label: "Identifier", value: servicesId }] : []),
      ],
      kind: "browser",
    },
    {
      id: "apple-revoke-key",
      title: "Revoke the Sign in with Apple key",
      description:
        "In Keys, open the key with this name, click Revoke and confirm. Client secrets minted from it stop working at once, and Apple can't undo a revoke: setting up again creates a new key.",
      actionLabel: "Keys",
      actionUrl: APPLE_KEYS_URL,
      fields: [{ label: "Key name", value: APPLE_KEY_NAME }],
      kind: "browser",
    },
    {
      id: "apple-primary-off",
      title: "Turn off Sign in with Apple on Remy ID's primary App ID",
      description: `In App IDs, open ${REMY_ID_APP_NAME}'s App ID, untick Sign in with Apple (this also drops the notification endpoint) and Save. Keep the App ID itself: setting up again ticks it back. Apps grouped with it lose Sign in with Apple too.`,
      actionLabel: "App IDs",
      actionUrl: APPLE_APP_IDS_URL,
      fields: [{ label: "Description", value: REMY_ID_APP_NAME }],
      kind: "browser",
    },
    removeStep(
      site,
      "apple",
      `The CLI guides you through the steps above, checks with Apple until it refuses the Services ID, then removes the Services ID, Team ID, Key ID and key from the Worker and ${site.secretsStore.label} (${site.secretsStore.place}). Apps added with Sign in with Apple stay registered until you remove them; to list them, run \`${siteCommand(site, "bun run setup app list")}\`.`,
    ),
  ];
}

/**
 * Console steps that undo an item's provider side, ending with the terminal step. Empty for items
 * without one done by hand (the CLI deletes the Turnstile widget through Cloudflare's API itself).
 * `clientId`: the provider's client ID (Google client ID, Apple Services ID), when known.
 */
export function removalGuide(
  site: RemyIdSite,
  id: SetupItemId,
  opts: { clientId?: string | null } = {},
): Array<GuideStep> {
  if (id === "google") {
    return googleRemovalGuide(site, { clientId: opts.clientId });
  }
  if (id === "apple") {
    return appleRemovalGuide(site, { servicesId: opts.clientId });
  }
  return [];
}

/** Steps as the contract carries them (SetupStepSchema): numbered "01", "02", …, with who does each. */
export function toNumberedSteps(steps: ReadonlyArray<GuideStep>) {
  return steps.map(({ kind, ...step }, i) => ({
    ...step,
    number: String(i + 1).padStart(2, "0"),
    actor: kind === "browser" ? ("browser" as const) : ("terminal" as const),
  }));
}

// ── Does Google actually accept us? ─────────────────────────────────────────────
// Keys being present proves nothing (production once pointed at a Desktop client and every
// "Continue with Google" failed). Google validates client_id + redirect_uri before any login,
// so an unauthenticated GET of the authorize URL tells us whether sign-in can work.

/**
 * invalid_client: Google has no such client ("The OAuth client was not found.").
 * deleted_client: the client was deleted in Google Cloud and is restorable for ~30 days.
 */
export type GoogleProbeResult =
  | "accepted"
  | "redirect_uri_mismatch"
  | "invalid_client"
  | "deleted_client"
  | "unknown";

export function googleAuthorizeProbeUrl(clientId: string, redirectUri: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export function classifyGoogleAuthorize(body: string): GoogleProbeResult {
  // Checked first: a deleted client is refused before Google looks at the redirect URI.
  if (body.includes("deleted_client") || body.includes("OAuth client was deleted")) {
    return "deleted_client";
  }
  if (body.includes("redirect_uri_mismatch")) {
    return "redirect_uri_mismatch";
  }
  if (body.includes("invalid_client") || body.includes("OAuth client was not found")) {
    return "invalid_client";
  }
  if (/Error 4\d\d/.test(body)) {
    return "unknown";
  }
  return "accepted";
}

export function googleProbeWarning(result: GoogleProbeResult): string | null {
  if (result === "redirect_uri_mismatch") {
    return "Google refuses the redirect URI (redirect_uri_mismatch). Check that the client is a Web application client with Remy ID's redirect URIs.";
  }
  if (result === "invalid_client") {
    return "Google doesn't recognise this client ID (invalid_client). It may have been deleted or belong to another project: check the ID, or create a new client with the wizard.";
  }
  if (result === "deleted_client") {
    return `Google says this OAuth client was deleted (deleted_client). Restore it in Google Cloud (Clients → Restore deleted OAuth clients, within about ${GOOGLE_RESTORE_DAYS} days), or create a new one with the wizard.`;
  }
  if (result === "unknown") {
    return "Google returned an error for the sign-in request. Open the client in Google Cloud and check its settings.";
  }
  return null;
}

/** Runs the probe with fetch (works in the Worker and in Bun). Network failure → "unknown". */
export async function probeGoogleAuthorize(
  clientId: string,
  redirectUri: string,
): Promise<GoogleProbeResult> {
  try {
    const res = await fetch(googleAuthorizeProbeUrl(clientId, redirectUri), { redirect: "follow" });
    return classifyGoogleAuthorize(await res.text());
  } catch {
    return "unknown";
  }
}

// ── Is the client secret right? ─────────────────────────────────────────────────
// The authorize probe can't see the secret: it only matters when the callback swaps the code for
// tokens. Google checks client credentials before the code, so a made-up code sent with the right
// secret gets `invalid_grant`, and with a wrong secret `invalid_client`. No consent, no user, no
// side effects. Shared by the Worker (staff-only, its own secret) and the CLI (the secrets store's copy).

export type GoogleSecretProbeResult = "valid" | "invalid_client" | "deleted_client" | "unknown";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export function classifyGoogleTokenError(error: unknown): GoogleSecretProbeResult {
  if (error === "invalid_grant") {
    return "valid";
  }
  if (error === "deleted_client") {
    return "deleted_client";
  }
  if (error === "invalid_client" || error === "unauthorized_client") {
    return "invalid_client";
  }
  return "unknown";
}

export async function probeGoogleClientSecret(
  clientId: string,
  clientSecret: string,
  redirectUri: string,
): Promise<GoogleSecretProbeResult> {
  try {
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code: "remy-id-setup-probe",
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }),
    });
    const body: unknown = await res.json();
    const error = typeof body === "object" && body !== null && "error" in body ? body.error : null;
    return classifyGoogleTokenError(error);
  } catch {
    return "unknown";
  }
}

export function googleSecretWarning(result: GoogleSecretProbeResult): string | null {
  if (result === "invalid_client") {
    return "Google refuses the client secret (invalid_client), so sign-in would fail after the account chooser. Run the wizard again with the client's current secret.";
  }
  if (result === "deleted_client") {
    return googleProbeWarning("deleted_client");
  }
  return null;
}

/**
 * Both probes: can Google start sign-in (client ID + redirect URI), and will the callback work
 * (client secret)? Returns the first warning, or null when Google accepts both.
 */
export async function probeGoogleSetup(
  clientId: string,
  clientSecret: string,
  redirectUri: string,
): Promise<string | null> {
  const [authorize, secret] = await Promise.all([
    probeGoogleAuthorize(clientId, redirectUri),
    probeGoogleClientSecret(clientId, clientSecret, redirectUri),
  ]);
  return googleProbeWarning(authorize) ?? googleSecretWarning(secret);
}

// ── Is the client really gone? ──────────────────────────────────────────────────
// After the client is deleted in Google Cloud, the same two probes prove it: the authorize URL is
// refused (deleted_client, or invalid_client once Google has purged it) and the token endpoint no
// longer answers invalid_grant for its secret. `bun run setup google -- --remove` waits for this
// before it removes the secrets.

/** True once Google refuses the client at the authorize URL and no longer accepts its secret. */
export function googleClientGone(
  authorize: GoogleProbeResult,
  secret: GoogleSecretProbeResult | null,
): boolean {
  const refused = authorize === "deleted_client" || authorize === "invalid_client";
  return refused && secret !== "valid";
}

export async function probeGoogleClientGone(
  clientId: string,
  clientSecret: string | null,
  redirectUri: string,
): Promise<{
  gone: boolean;
  authorize: GoogleProbeResult;
  secret: GoogleSecretProbeResult | null;
}> {
  const [authorize, secret] = await Promise.all([
    probeGoogleAuthorize(clientId, redirectUri),
    clientSecret ? probeGoogleClientSecret(clientId, clientSecret, redirectUri) : null,
  ]);
  return { gone: googleClientGone(authorize, secret), authorize, secret };
}

/**
 * The Google authorize URL a deployed Remy ID really sends users to (null when Google is off or
 * the server is unreachable). Its client_id is public: every "Continue with Google" carries it.
 */
export async function fetchLiveGoogleAuthorizeUrl(origin: string): Promise<string | null> {
  try {
    const res = await fetch(`${origin}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ provider: "google", callbackURL: "/account", disableRedirect: true }),
    });
    if (!res.ok) {
      return null;
    }
    const body: unknown = await res.json();
    const url = typeof body === "object" && body !== null && "url" in body ? body.url : null;
    return typeof url === "string" && url.startsWith("https://accounts.google.com/") ? url : null;
  } catch {
    return null;
  }
}

/** client_id of a Google authorize URL, or null. */
export function googleClientIdFromUrl(url: string | null): string | null {
  if (!url) {
    return null;
  }
  try {
    return new URL(url).searchParams.get("client_id")?.trim() || null;
  } catch {
    return null;
  }
}
