// The "add app" item (plans/mobile-sign-in.md): one row per Remy app with its Remy ID clients and its
// phone identities, behind the apps.* procedures (src/contract/apps.ts, src/app/routers/apps.ts) and
// read by the token-exchange grant (src/lib/token-exchange.ts) and Apple's notices
// (src/lib/apple-notifications.ts). Nothing about an app is hardcoded anywhere else.
//
// What is typed in: the app's key and name, its bundle id / package / desktop loopback, which sign-in
// methods are on, and its web client's redirects. Everything else is derived (deriveApp): the native
// client's redirect URIs and grants, and the audiences the grant accepts. apps.add creates what
// apps.remove takes away; no app id is final yet, so changing one is apps.update (keeps the clients)
// or apps.remove + apps.add.
import { symmetricDecrypt } from "better-auth/crypto";
import type {
  AddAppInput,
  AddAppResult,
  AppCheck,
  AppClientState,
  AppConfig,
  AppView,
  RemoveAppResult,
  UpdateAppInput,
  UpdateAppResult,
} from "../contract/apps";
import { AdminError, PRODUCTION_REDIRECTS, safeParseStringArray } from "./admin";
import type { D1DatabaseLike, RedirectContext } from "./admin";
import {
  appleClientSecret,
  isAppleIdentifier,
  probeAppleBundleId,
  readAppleSettings,
  revokeAppleToken,
} from "./apple";
import type { AppleFetch, AppleSettings } from "./apple";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { queueProviderRevocation } from "./provider-revocations";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import { TOKEN_EXCHANGE_GRANT, deleteClient, registerClient } from "./clients";
import { DOCTOR_COMMAND } from "./setup-checklist";
import { googleClientsUrl, toNumberedSteps } from "./setup-providers";
import type { GuideStep } from "./setup-providers";
import { deleteClientEventRows, parseEventsUriInput, saveClientEventsUri } from "./security-events";
import { REMY_ID_MCP_CLIENT_ID, providerSecretNames, readStringProp } from "./setup-spec";

// ── Names ─────────────────────────────────────────────────────────────────────────

export { TOKEN_EXCHANGE_GRANT };
/** The grants every native client has. */
export const BASE_NATIVE_GRANTS = ["authorization_code", "refresh_token"] as const;
/** `<bundle id, lowercased>:/oauth/callback`: what the shared client registers by default. */
export const APP_REDIRECT_PATH = "/oauth/callback";
/** The desktop app's loopback redirect (any port matches at sign-in, RFC 8252 §7.3). */
export const DESKTOP_LOOPBACK_REDIRECT = "http://127.0.0.1/callback";
/** Default native client id: `<app id>-app`. The web client defaults to the app id itself. */
export const NATIVE_CLIENT_SUFFIX = "-app";
/** The CLI that walks this item (cli/setup-app.ts). */
export const APP_COMMAND = "bun run setup app";

export const APP_AUDIT_ACTIONS = {
  added: AUDIT_ACTIONS.appAdded,
  updated: AUDIT_ACTIONS.appUpdated,
  removed: AUDIT_ACTIONS.appRemoved,
} as const;

const ANDROID_PACKAGE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const GOOGLE_CLIENT_ID = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;
const SHA1_FINGERPRINT = /^([0-9A-F]{2}:){19}[0-9A-F]{2}$/;

// ── The stored app ────────────────────────────────────────────────────────────────

export interface AppIos {
  bundleId: string;
  apple: boolean;
  googleIosClientId: string | null;
}

export interface AppAndroid {
  packageName: string;
  googleClientIds: Array<string>;
  certSha1s: Array<string>;
}

export interface RegisteredApp {
  id: string;
  name: string;
  webClientId: string | null;
  nativeClientId: string | null;
  ios: AppIos | null;
  android: AppAndroid | null;
  desktop: { loopback: boolean } | null;
  createdAt: number;
  updatedAt: number;
}

interface AppRow {
  id: string;
  name: string;
  webClientId: string | null;
  nativeClientId: string | null;
  desktopLoopback: number | null;
  createdAt: number;
  updatedAt: number;
}

interface PlatformRow {
  appId: string;
  platform: string;
  identifier: string;
  apple: number;
  googleClientIds: string;
  certSha1s: string;
}

function toApp(row: AppRow, platforms: ReadonlyArray<PlatformRow>): RegisteredApp {
  const ios = platforms.find((p) => p.appId === row.id && p.platform === "ios");
  const android = platforms.find((p) => p.appId === row.id && p.platform === "android");
  return {
    id: row.id,
    name: row.name,
    webClientId: row.webClientId,
    nativeClientId: row.nativeClientId,
    ios: ios
      ? {
          bundleId: ios.identifier,
          apple: Boolean(ios.apple),
          googleIosClientId: safeParseStringArray(ios.googleClientIds)[0] ?? null,
        }
      : null,
    android: android
      ? {
          packageName: android.identifier,
          googleClientIds: safeParseStringArray(android.googleClientIds),
          certSha1s: safeParseStringArray(android.certSha1s),
        }
      : null,
    desktop: row.desktopLoopback === null ? null : { loopback: Boolean(row.desktopLoopback) },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const APP_COLUMNS =
  "id, name, webClientId, nativeClientId, desktopLoopback, createdAt, updatedAt" as const;

/** Every registered app, by id. */
export async function readApps(db: D1DatabaseLike): Promise<Array<RegisteredApp>> {
  const [apps, platforms] = await Promise.all([
    db.prepare(`SELECT ${APP_COLUMNS} FROM app ORDER BY id`).all<AppRow>(),
    db
      .prepare(
        "SELECT appId, platform, identifier, apple, googleClientIds, certSha1s FROM app_platform",
      )
      .all<PlatformRow>(),
  ]);
  const rows = platforms.results ?? [];
  return (apps.results ?? []).map((row) => toApp(row, rows));
}

export async function readApp(db: D1DatabaseLike, id: string): Promise<RegisteredApp | null> {
  const row = await db
    .prepare(`SELECT ${APP_COLUMNS} FROM app WHERE id = ?`)
    .bind(id)
    .first<AppRow>();
  if (!row) {
    return null;
  }
  const platforms = await db
    .prepare(
      "SELECT appId, platform, identifier, apple, googleClientIds, certSha1s FROM app_platform WHERE appId = ?",
    )
    .bind(id)
    .all<PlatformRow>();
  return toApp(row, platforms.results ?? []);
}

/** The app whose native client this is (the token-exchange grant's step 2), or null. */
export async function appForNativeClient(
  db: D1DatabaseLike,
  clientId: string,
): Promise<RegisteredApp | null> {
  const row = await db
    .prepare("SELECT id FROM app WHERE nativeClientId = ?")
    .bind(clientId)
    .first<{ id: string }>();
  return row ? readApp(db, row.id) : null;
}

/**
 * Bundle ids with native Sign in with Apple on, across every app: the `aud` values Apple's
 * notices about native sign-ins carry (src/lib/apple-notifications.ts). Empty when the tables
 * don't exist yet.
 */
export async function registryAppleBundleIds(
  db: D1DatabaseLike | undefined,
): Promise<Array<string>> {
  if (!db) {
    return [];
  }
  try {
    const res = await db
      .prepare(
        "SELECT identifier FROM app_platform WHERE platform = 'ios' AND apple = 1 ORDER BY identifier",
      )
      .all<{ identifier: string }>();
    return (res.results ?? []).map((row) => row.identifier);
  } catch {
    return [];
  }
}

/** clients.delete: an app no longer points at a client that is gone (apps.add creates it again). */
export async function forgetAppClient(db: D1DatabaseLike, clientId: string): Promise<void> {
  try {
    const now = Date.now();
    await db
      .prepare("UPDATE app SET webClientId = NULL, updatedAt = ? WHERE webClientId = ?")
      .bind(now, clientId)
      .run();
    await db
      .prepare("UPDATE app SET nativeClientId = NULL, updatedAt = ? WHERE nativeClientId = ?")
      .bind(now, clientId)
      .run();
    await db
      .prepare("DELETE FROM token_exchange_redemption WHERE clientId = ?")
      .bind(clientId)
      .run();
  } catch {
    // Tables not there yet: nothing points at the client.
  }
}

// ── Derived ───────────────────────────────────────────────────────────────────────

export interface DerivedApp {
  redirectUris: Array<string>;
  grantTypes: Array<string>;
  tokenExchange: boolean;
  appleAudiences: Array<string>;
  googleAudiences: Array<string>;
  googleAuthorizedParties: Array<string>;
  /** The private-use scheme the app's deep link uses, or null (loopback only). */
  scheme: string | null;
}

function unique(values: ReadonlyArray<string | null | undefined>): Array<string> {
  return [...new Set(values.filter((v): v is string => Boolean(v)))];
}

/** Remy ID's Google web client id (the `aud` of Android Credential Manager tokens), if set. */
export function googleWebClientId(env: unknown): string | null {
  return readStringProp(env, providerSecretNames("google")[0]) || null;
}

/** The native client's redirects and grants and the grant's audiences, from the platforms. */
export function deriveApp(
  app: Pick<RegisteredApp, "ios" | "android" | "desktop">,
  googleWebClient: string | null,
): DerivedApp {
  const iosScheme = app.ios ? app.ios.bundleId.toLowerCase() : null;
  const androidScheme = app.android ? app.android.packageName.toLowerCase() : null;
  const scheme = iosScheme ?? androidScheme;
  const redirectUris = unique([
    iosScheme && `${iosScheme}:${APP_REDIRECT_PATH}`,
    androidScheme && `${androidScheme}:${APP_REDIRECT_PATH}`,
    app.desktop?.loopback ? DESKTOP_LOOPBACK_REDIRECT : null,
  ]);
  const appleAudiences = app.ios?.apple ? [app.ios.bundleId] : [];
  const googleAuthorizedParties = unique([
    ...(app.android?.googleClientIds ?? []),
    app.ios?.googleIosClientId,
  ]);
  // Android tokens carry Remy ID's web client as `aud`; an iOS client without a server client id
  // is its own `aud`. Only `azp` says which app asked.
  const googleAudiences =
    googleAuthorizedParties.length > 0
      ? unique([
          app.android?.googleClientIds.length ? googleWebClient : null,
          app.ios?.googleIosClientId,
        ])
      : [];
  const tokenExchange = appleAudiences.length > 0 || googleAudiences.length > 0;
  return {
    redirectUris,
    grantTypes: [...BASE_NATIVE_GRANTS, ...(tokenExchange ? [TOKEN_EXCHANGE_GRANT] : [])],
    tokenExchange,
    appleAudiences,
    googleAudiences,
    googleAuthorizedParties,
    scheme,
  };
}

// ── The Remy ID side of each client ───────────────────────────────────────────────

interface ClientRow {
  clientId: string;
  disabled: number | null;
  redirectUris: string | null;
  grantTypes: string | null;
  tokenEndpointAuthMethod: string | null;
}

async function readClientRow(db: D1DatabaseLike, clientId: string): Promise<ClientRow | null> {
  return db
    .prepare(
      "SELECT clientId, disabled, redirectUris, grantTypes, tokenEndpointAuthMethod FROM oauthClient WHERE clientId = ?",
    )
    .bind(clientId)
    .first<ClientRow>();
}

function sameSet(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  const left = new Set(a);
  return left.size === new Set(b).size && b.every((v) => left.has(v));
}

async function clientStates(
  db: D1DatabaseLike,
  app: RegisteredApp,
  derived: DerivedApp,
): Promise<Array<AppClientState>> {
  const states: Array<AppClientState> = [];
  if (app.nativeClientId) {
    const row = await readClientRow(db, app.nativeClientId);
    if (!row) {
      states.push({
        clientId: app.nativeClientId,
        kind: "native",
        state: "missing",
        detail: `deleted outside apps.*: \`${APP_COMMAND} add ${app.id} …\` registers it again`,
      });
    } else {
      const redirects = safeParseStringArray(row.redirectUris);
      const grants = safeParseStringArray(row.grantTypes);
      const drift = [
        sameSet(redirects, derived.redirectUris)
          ? null
          : `redirect URIs are ${redirects.join(", ") || "none"}, not ${derived.redirectUris.join(", ")}`,
        sameSet(grants, derived.grantTypes)
          ? null
          : `grants are ${grants.join(", ") || "none"}, not ${derived.grantTypes.join(", ")}`,
        row.tokenEndpointAuthMethod === "none" ? null : "it is not a public client",
      ].filter((d): d is string => d !== null);
      states.push({
        clientId: app.nativeClientId,
        kind: "native",
        state: row.disabled ? "disabled" : drift.length > 0 ? "drifted" : "ok",
        detail: row.disabled
          ? "disabled: nobody can sign in to the app"
          : drift.length > 0
            ? `${drift.join("; ")}: \`${APP_COMMAND} add ${app.id} …\` sets them again`
            : derived.tokenExchange
              ? "enabled, with the token-exchange grant"
              : "enabled",
      });
    }
  }
  if (app.webClientId) {
    const row = await readClientRow(db, app.webClientId);
    states.push({
      clientId: app.webClientId,
      kind: "web",
      state: !row ? "missing" : row.disabled ? "disabled" : "ok",
      detail: !row
        ? `deleted outside apps.*: \`${APP_COMMAND} add ${app.id} --web-redirect …\` registers it again`
        : row.disabled
          ? "disabled"
          : "enabled",
    });
  }
  return states;
}

function appProblems(
  app: RegisteredApp,
  states: ReadonlyArray<AppClientState>,
  env: unknown,
  hasAppleSettings: boolean,
): Array<string> {
  const problems = states.flatMap((s) =>
    s.state === "missing" || s.state === "drifted"
      ? [`${s.kind === "native" ? "App" : "Web"} client ${s.clientId}: ${s.detail}`]
      : [],
  );
  if (app.ios?.apple && !hasAppleSettings) {
    problems.push(
      "Native Sign in with Apple is on, but Sign in with Apple isn't set up on Remy ID (bun run setup apple).",
    );
  }
  if ((app.android?.googleClientIds.length ?? 0) > 0 && !googleWebClientId(env)) {
    problems.push(
      "Google Android clients are set, but Remy ID's Google web client isn't (bun run setup google).",
    );
  }
  return problems;
}

/** One app as apps.list shows it. `appleSettings`: Remy ID's Apple key (or the local fake's). */
export async function appView(
  db: D1DatabaseLike,
  app: RegisteredApp,
  env: unknown,
  appleSettings: AppleSettings | null = readAppleSettings(env),
): Promise<AppView> {
  const derived = deriveApp(app, googleWebClientId(env));
  const clients = await clientStates(db, app, derived);
  return {
    ...app,
    redirectUris: derived.redirectUris,
    grantTypes: derived.grantTypes,
    appleAudiences: derived.appleAudiences,
    googleAudiences: derived.googleAudiences,
    googleAuthorizedParties: derived.googleAuthorizedParties,
    clients,
    problems: appProblems(app, clients, env, appleSettings !== null),
  };
}

export async function listApps(
  db: D1DatabaseLike,
  env: unknown,
  appleSettings: AppleSettings | null = readAppleSettings(env),
): Promise<{ apps: Array<AppView> }> {
  const apps = await readApps(db);
  return { apps: await Promise.all(apps.map((app) => appView(db, app, env, appleSettings))) };
}

// ── Input checks ──────────────────────────────────────────────────────────────────

function normalizeIos(
  ios: { bundleId: string; apple: boolean; googleIosClientId?: string } | undefined | null,
): AppIos | null {
  if (!ios) {
    return null;
  }
  const bundleId = ios.bundleId.trim();
  if (!isAppleIdentifier(bundleId) || !bundleId.includes(".")) {
    throw new AdminError(
      400,
      `"${bundleId}" is not a bundle id (reverse-DNS letters, digits, hyphens and dots, e.g. net.ubuntusoftware.remysport).`,
    );
  }
  const google = ios.googleIosClientId?.trim() || null;
  if (google && !GOOGLE_CLIENT_ID.test(google)) {
    throw new AdminError(400, `"${google}" is not a Google OAuth client id.`);
  }
  return { bundleId, apple: ios.apple, googleIosClientId: google };
}

function normalizeAndroid(
  android:
    | { packageName: string; googleClientIds: Array<string>; certSha1s: Array<string> }
    | undefined
    | null,
): AppAndroid | null {
  if (!android) {
    return null;
  }
  const packageName = android.packageName.trim();
  if (!ANDROID_PACKAGE.test(packageName)) {
    throw new AdminError(
      400,
      `"${packageName}" is not an Android package name (e.g. net.ubuntusoftware.remysport).`,
    );
  }
  const googleClientIds = unique(android.googleClientIds.map((id) => id.trim()));
  for (const id of googleClientIds) {
    if (!GOOGLE_CLIENT_ID.test(id)) {
      throw new AdminError(400, `"${id}" is not a Google OAuth client id.`);
    }
  }
  const certSha1s = unique(android.certSha1s.map((sha) => sha.trim().toUpperCase()));
  for (const sha of certSha1s) {
    if (!SHA1_FINGERPRINT.test(sha)) {
      throw new AdminError(
        400,
        `"${sha}" is not a SHA-1 certificate fingerprint (20 hex pairs separated by colons).`,
      );
    }
  }
  return { packageName, googleClientIds, certSha1s };
}

/** A bundle id or package belongs to one app only. */
async function assertIdentifiersFree(
  db: D1DatabaseLike,
  appId: string,
  identifiers: ReadonlyArray<string>,
): Promise<void> {
  for (const identifier of identifiers) {
    const owner = await db
      .prepare("SELECT appId FROM app_platform WHERE identifier = ? AND appId != ?")
      .bind(identifier, appId)
      .first<{ appId: string }>();
    if (owner) {
      throw new AdminError(
        400,
        `${identifier} already belongs to app ${owner.appId}: a bundle id or package is one app's.`,
      );
    }
  }
}

/** A client id belongs to one app only, and never to Remy ID's own MCP client. */
async function assertClientIdFree(
  db: D1DatabaseLike,
  appId: string,
  clientId: string,
): Promise<void> {
  if (clientId === REMY_ID_MCP_CLIENT_ID) {
    throw new AdminError(400, `${clientId} is Remy ID's MCP client, not an app's.`);
  }
  const owner = await db
    .prepare("SELECT id FROM app WHERE (webClientId = ? OR nativeClientId = ?) AND id != ?")
    .bind(clientId, clientId, appId)
    .first<{ id: string }>();
  if (owner) {
    throw new AdminError(400, `Client ${clientId} already belongs to app ${owner.id}.`);
  }
}

// ── Writes ────────────────────────────────────────────────────────────────────────

async function writePlatforms(db: D1DatabaseLike, app: RegisteredApp): Promise<void> {
  await db.prepare("DELETE FROM app_platform WHERE appId = ?").bind(app.id).run();
  if (app.ios) {
    await db
      .prepare(
        "INSERT INTO app_platform (appId, platform, identifier, apple, googleClientIds, certSha1s) VALUES (?, 'ios', ?, ?, ?, '[]')",
      )
      .bind(
        app.id,
        app.ios.bundleId,
        app.ios.apple ? 1 : 0,
        JSON.stringify(app.ios.googleIosClientId ? [app.ios.googleIosClientId] : []),
      )
      .run();
  }
  if (app.android) {
    await db
      .prepare(
        "INSERT INTO app_platform (appId, platform, identifier, apple, googleClientIds, certSha1s) VALUES (?, 'android', ?, 0, ?, ?)",
      )
      .bind(
        app.id,
        app.android.packageName,
        JSON.stringify(app.android.googleClientIds),
        JSON.stringify(app.android.certSha1s),
      )
      .run();
  }
}

async function writeApp(db: D1DatabaseLike, app: RegisteredApp): Promise<void> {
  await db
    .prepare(
      `INSERT INTO app (id, name, webClientId, nativeClientId, desktopLoopback, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, webClientId = excluded.webClientId,
         nativeClientId = excluded.nativeClientId, desktopLoopback = excluded.desktopLoopback,
         updatedAt = excluded.updatedAt`,
    )
    .bind(
      app.id,
      app.name,
      app.webClientId,
      app.nativeClientId,
      app.desktop === null ? null : app.desktop.loopback ? 1 : 0,
      app.createdAt,
      app.updatedAt,
    )
    .run();
  await writePlatforms(db, app);
}

/**
 * Registers (or re-syncs) the native client through clients.register's code, then sets its
 * derived grants: registerClient writes only the base ones.
 */
async function syncNativeClient(
  db: D1DatabaseLike,
  app: RegisteredApp,
  derived: DerivedApp,
  actorEmail: string | null,
  meta: RequestMeta,
  redirects: RedirectContext,
): Promise<"created" | "updated"> {
  if (!app.nativeClientId) {
    throw new AdminError(500, "No native client id");
  }
  if (derived.redirectUris.length === 0) {
    throw new AdminError(
      400,
      "The phone and desktop client needs an iPhone bundle id, an Android package or desktop loopback.",
    );
  }
  const result = await registerClient(
    db,
    {
      clientId: app.nativeClientId,
      name: app.name,
      applicationType: "native",
      redirectUris: derived.redirectUris,
      rotate: false,
    },
    actorEmail,
    meta,
    redirects,
  );
  await db
    .prepare("UPDATE oauthClient SET grantTypes = ? WHERE clientId = ?")
    .bind(JSON.stringify(derived.grantTypes), app.nativeClientId)
    .run();
  return result.outcome === "created" ? "created" : "updated";
}

// ── Guides ────────────────────────────────────────────────────────────────────────

const APPLE_APP_IDS_URL = "https://developer.apple.com/account/resources/identifiers/list/bundleId";

function checkStep(app: { id: string }): GuideStep {
  return {
    id: "app-check",
    title: "Check the app",
    description:
      "Remy ID checks its side (clients, redirect URIs, grants) and asks Apple whether it accepts a client secret for each bundle id with Sign in with Apple on.",
    actionLabel: null,
    actionUrl: null,
    fields: [
      { label: "Check", value: `${APP_COMMAND} check ${app.id}` },
      { label: "Everything", value: DOCTOR_COMMAND },
    ],
    kind: "save",
  };
}

/** What is left in the Apple and Google consoles after apps.add / apps.update, then the check. */
export function appSetupGuide(app: RegisteredApp): Array<GuideStep> {
  const steps: Array<GuideStep> = [];
  if (app.ios?.apple) {
    steps.push({
      id: "app-apple-app-id",
      title: `Turn on Sign in with Apple for ${app.ios.bundleId}`,
      description: `On the organisation team, in Identifiers, open (or register) the App ID ${app.ios.bundleId}, tick Sign in with Apple, click Configure, choose "Group with an existing primary App ID" and pick Remy ID's primary App ID, then Save. Remy ID's key signs for it: nothing to copy back.`,
      actionLabel: "App IDs",
      actionUrl: APPLE_APP_IDS_URL,
      fields: [{ label: "Bundle ID", value: app.ios.bundleId }],
      kind: "browser",
    });
  }
  const googleIds = unique([...(app.android?.googleClientIds ?? []), app.ios?.googleIosClientId]);
  if (app.android && app.android.googleClientIds.length > 0) {
    steps.push({
      id: "app-google-android",
      title: `Check the Android OAuth clients for ${app.android.packageName}`,
      description: `In Google Cloud (the project holding Remy ID's web client), each Android client must have package ${app.android.packageName} and one of the signing-certificate SHA-1s below (debug, upload, Play App Signing). Google can't be asked about an Android client's fingerprint: only a signed app proves it.`,
      actionLabel: "Open Clients",
      actionUrl: googleClientsUrl({ clientId: googleIds[0] ?? null }),
      fields: [
        { label: "Package name", value: app.android.packageName },
        ...app.android.certSha1s.map((value, i) => ({ label: `SHA-1 ${i + 1}`, value })),
        ...app.android.googleClientIds.map((value, i) => ({
          label: `Client ID ${i + 1}`,
          value,
        })),
      ],
      kind: "browser",
    });
  }
  steps.push(checkStep(app));
  return steps;
}

/** What to undo in the consoles once the app is gone from Remy ID. */
export function appRemovalGuide(app: RegisteredApp): Array<GuideStep> {
  const steps: Array<GuideStep> = [];
  if (app.ios?.apple) {
    steps.push({
      id: "app-apple-off",
      title: `Turn off Sign in with Apple for ${app.ios.bundleId}`,
      description: `In App IDs, open ${app.ios.bundleId}, untick Sign in with Apple and Save (or remove the App ID if nothing else uses it). Remy ID's primary App ID, Services ID and key stay: other apps and the web use them.`,
      actionLabel: "App IDs",
      actionUrl: APPLE_APP_IDS_URL,
      fields: [{ label: "Bundle ID", value: app.ios.bundleId }],
      kind: "browser",
    });
  }
  const googleIds = unique([...(app.android?.googleClientIds ?? []), app.ios?.googleIosClientId]);
  if (googleIds.length > 0) {
    steps.push({
      id: "app-google-delete",
      title: "Delete the app's Google OAuth clients",
      description:
        "On Clients, delete each client below (bin icon, type DELETE). Keep Remy ID's own web client: the web and other apps use it.",
      actionLabel: "Open Clients",
      actionUrl: googleClientsUrl({ clientId: googleIds[0] }),
      fields: googleIds.map((value, i) => ({ label: `Client ID ${i + 1}`, value })),
      kind: "browser",
    });
  }
  steps.push({
    id: "app-gone",
    title: "Check it is gone",
    description: "The app is no longer listed, and no client of it is left.",
    actionLabel: null,
    actionUrl: null,
    fields: [{ label: "Check", value: `${APP_COMMAND} list` }],
    kind: "remove",
  });
  return steps;
}

/** The `plugins` block of an app's tauri.conf.json (deep-link and the shared client). */
interface TauriPlugins {
  "deep-link"?: {
    desktop: { schemes: Array<string> };
    mobile: Array<{ scheme: Array<string>; appLink: boolean }>;
  };
  "remy-id": { issuer: string; clientId: string | null; nativeApple?: boolean };
}

/** What the app pastes into tauri.conf.json `plugins` (clients/README.md). */
export function appConfig(app: RegisteredApp, origin: string, env: unknown): AppConfig {
  const derived = deriveApp(app, googleWebClientId(env));
  const nativeApple = Boolean(app.ios?.apple);
  const plugins: TauriPlugins = {
    ...(derived.scheme
      ? {
          "deep-link": {
            desktop: { schemes: [derived.scheme] },
            mobile: [{ scheme: [derived.scheme], appLink: false }],
          },
        }
      : null),
    "remy-id": {
      issuer: origin,
      clientId: app.nativeClientId,
      ...(nativeApple ? { nativeApple: true } : null),
    },
  };
  return {
    issuer: origin,
    clientId: app.nativeClientId,
    redirectUri: derived.scheme ? `${derived.scheme}:${APP_REDIRECT_PATH}` : null,
    loopbackRedirectUri: app.desktop?.loopback ? DESKTOP_LOOPBACK_REDIRECT : null,
    nativeApple,
    googleServerClientId: derived.googleAudiences.length > 0 ? googleWebClientId(env) : null,
    tauriConf: JSON.stringify(plugins, null, 2),
  };
}

// ── apps.add / apps.update / apps.remove ──────────────────────────────────────────

export interface AppWriteContext {
  db: D1DatabaseLike;
  env: unknown;
  actorEmail: string | null;
  meta: RequestMeta;
  /** Remy ID's origin as the caller reached it (the issuer the app config names). */
  origin: string;
  redirects?: RedirectContext;
  now?: number;
  appleSettings?: AppleSettings | null;
}

function describePlatforms(app: RegisteredApp): string {
  return (
    [
      app.ios ? `iOS ${app.ios.bundleId}${app.ios.apple ? " (Apple on)" : ""}` : null,
      app.android ? `Android ${app.android.packageName}` : null,
      app.desktop ? `desktop${app.desktop.loopback ? " (loopback)" : ""}` : null,
    ]
      .filter(Boolean)
      .join(", ") || "no platforms"
  );
}

/**
 * apps.add: creates the app, or (same id) updates it to exactly what is sent. Never drops a client:
 * an app that has one keeps it (apps.remove takes clients away).
 */
export async function addApp(ctx: AppWriteContext, input: AddAppInput): Promise<AddAppResult> {
  const { db } = ctx;
  const redirects = ctx.redirects ?? PRODUCTION_REDIRECTS;
  const now = ctx.now ?? Date.now();
  const existing = await readApp(db, input.id);
  // A bad events URL is refused before anything is written.
  const nativeEvents =
    input.native?.eventsUri === undefined ? undefined : parseEventsUriInput(input.native.eventsUri);
  const webEvents =
    input.web?.eventsUri === undefined ? undefined : parseEventsUriInput(input.web.eventsUri);

  const nativeClientId = input.native
    ? (input.native.clientId ?? existing?.nativeClientId ?? `${input.id}${NATIVE_CLIENT_SUFFIX}`)
    : (existing?.nativeClientId ?? null);
  const webClientId = input.web
    ? (input.web.clientId ?? existing?.webClientId ?? input.id)
    : (existing?.webClientId ?? null);
  if (existing?.nativeClientId && nativeClientId !== existing.nativeClientId) {
    throw new AdminError(
      400,
      `App ${input.id} uses ${existing.nativeClientId} for its apps; to change client ids, remove the app and add it again.`,
    );
  }
  if (existing?.webClientId && webClientId !== existing.webClientId) {
    throw new AdminError(
      400,
      `App ${input.id} uses ${existing.webClientId} for the web; to change client ids, remove the app and add it again.`,
    );
  }
  if (nativeClientId && nativeClientId === webClientId) {
    throw new AdminError(400, "The web client and the app client need different client ids.");
  }
  if (!input.native && !input.web && !existing) {
    throw new AdminError(400, "An app needs a web client, a phone/desktop client, or both.");
  }

  const app: RegisteredApp = {
    id: input.id,
    name: input.name,
    webClientId,
    nativeClientId,
    ios: input.native ? normalizeIos(input.native.ios) : (existing?.ios ?? null),
    android: input.native ? normalizeAndroid(input.native.android) : (existing?.android ?? null),
    desktop: input.native ? (input.native.desktop ?? null) : (existing?.desktop ?? null),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await assertIdentifiersFree(db, app.id, unique([app.ios?.bundleId, app.android?.packageName]));
  for (const clientId of unique([app.nativeClientId, app.webClientId])) {
    await assertClientIdFree(db, app.id, clientId);
  }
  const derived = deriveApp(app, googleWebClientId(ctx.env));

  // Clients first: a refused redirect leaves no row behind.
  if (app.nativeClientId && (input.native || existing?.nativeClientId)) {
    await syncNativeClient(db, app, derived, ctx.actorEmail, ctx.meta, redirects);
    if (nativeEvents !== undefined) {
      await saveClientEventsUri(
        db,
        { clientId: app.nativeClientId, name: app.name, eventsUri: nativeEvents },
        ctx.actorEmail,
        ctx.meta,
      );
    }
  }
  let webClientSecret: string | null = null;
  if (input.web && app.webClientId) {
    const web = await registerClient(
      db,
      {
        clientId: app.webClientId,
        name: app.name,
        applicationType: "web",
        redirectUris: input.web.redirectUris,
        postLogoutRedirectUris: input.web.logoutRedirectUris,
        rotate: false,
      },
      ctx.actorEmail,
      ctx.meta,
      redirects,
    );
    webClientSecret = web.clientSecret;
    if (webEvents !== undefined) {
      await saveClientEventsUri(
        db,
        { clientId: app.webClientId, name: app.name, eventsUri: webEvents },
        ctx.actorEmail,
        ctx.meta,
      );
    }
  }
  await writeApp(db, app);
  await logAudit(db, {
    action: existing ? APP_AUDIT_ACTIONS.updated : APP_AUDIT_ACTIONS.added,
    actorEmail: ctx.actorEmail,
    target: app.id,
    detail: `${existing ? "Updated" : "Added"} app ${app.name}: ${describePlatforms(app)}; clients ${unique([app.nativeClientId, app.webClientId]).join(", ")}`,
    meta: ctx.meta,
  });
  return {
    outcome: existing ? "updated" : "created",
    app: await appView(db, app, ctx.env, ctx.appleSettings ?? readAppleSettings(ctx.env)),
    webClientSecret,
    steps: toNumberedSteps(appSetupGuide(app)),
    config: appConfig(app, ctx.origin, ctx.env),
  };
}

/** apps.update: only what is sent changes; the clients (and everyone's tokens) stay. */
export async function updateApp(
  ctx: AppWriteContext,
  input: UpdateAppInput,
): Promise<UpdateAppResult> {
  const { db } = ctx;
  const existing = await readApp(db, input.id);
  if (!existing) {
    throw new AdminError(404, `No app ${input.id}: add it with ${APP_COMMAND} add ${input.id}.`);
  }
  const eventsUri =
    input.eventsUri === undefined ? undefined : parseEventsUriInput(input.eventsUri);
  const app: RegisteredApp = {
    ...existing,
    name: input.name ?? existing.name,
    ios: input.ios === undefined ? existing.ios : normalizeIos(input.ios),
    android: input.android === undefined ? existing.android : normalizeAndroid(input.android),
    desktop: input.desktop === undefined ? existing.desktop : input.desktop,
    updatedAt: ctx.now ?? Date.now(),
  };
  const platformsChanged =
    input.ios !== undefined || input.android !== undefined || input.desktop !== undefined;
  if (platformsChanged || input.eventsUri !== undefined) {
    if (!app.nativeClientId) {
      throw new AdminError(
        400,
        `App ${app.id} has no phone/desktop client: add one with ${APP_COMMAND} add ${app.id} --ios … (or --android, --desktop-loopback).`,
      );
    }
  }
  await assertIdentifiersFree(db, app.id, unique([app.ios?.bundleId, app.android?.packageName]));
  const derived = deriveApp(app, googleWebClientId(ctx.env));
  if (app.nativeClientId && (platformsChanged || input.name !== undefined)) {
    await syncNativeClient(
      db,
      app,
      derived,
      ctx.actorEmail,
      ctx.meta,
      ctx.redirects ?? PRODUCTION_REDIRECTS,
    );
  }
  if (app.nativeClientId && eventsUri !== undefined) {
    await saveClientEventsUri(
      db,
      { clientId: app.nativeClientId, name: app.name, eventsUri },
      ctx.actorEmail,
      ctx.meta,
    );
  }
  await writeApp(db, app);
  await logAudit(db, {
    action: APP_AUDIT_ACTIONS.updated,
    actorEmail: ctx.actorEmail,
    target: app.id,
    detail: `Updated app ${app.name}: ${describePlatforms(app)}`,
    meta: ctx.meta,
  });
  return {
    app: await appView(db, app, ctx.env, ctx.appleSettings ?? readAppleSettings(ctx.env)),
    steps: toNumberedSteps(appSetupGuide(app)),
    config: appConfig(app, ctx.origin, ctx.env),
  };
}

export interface RemoveAppDeps {
  /** Apple's endpoints (the fakes in tests and local dev). */
  fetch?: AppleFetch;
  appleSettings?: AppleSettings | null;
  now?: number;
}

async function storedRefreshToken(value: string, secret: string): Promise<string> {
  if (!secret || !(value.startsWith("$ba$") || /^[0-9a-f]+$/i.test(value))) {
    return value;
  }
  try {
    return await symmetricDecrypt({ key: secret, data: value });
  } catch {
    return value;
  }
}

/** Revokes at Apple, then deletes, the Apple refresh tokens people got through these bundle ids. */
async function dropAppleGrants(
  db: D1DatabaseLike,
  bundleIds: ReadonlyArray<string>,
  env: unknown,
  deps: RemoveAppDeps,
): Promise<RemoveAppResult["appleGrants"]> {
  const counts = { revoked: 0, failed: 0, deleted: 0 };
  if (bundleIds.length === 0) {
    return counts;
  }
  const settings = deps.appleSettings === undefined ? readAppleSettings(env) : deps.appleSettings;
  const secret = readStringProp(env, "BETTER_AUTH_SECRET");
  for (const bundleId of bundleIds) {
    const rows = await db
      .prepare("SELECT userId, refreshToken FROM apple_grant WHERE appleClientId = ?")
      .bind(bundleId)
      .all<{ userId: string; refreshToken: string }>();
    for (const row of rows.results ?? []) {
      const token = await storedRefreshToken(row.refreshToken, secret);
      try {
        if (!settings) {
          throw new Error("Sign in with Apple is not set up on this server");
        }
        await revokeAppleToken(
          {
            clientId: bundleId,
            clientSecret: await appleClientSecret(settings, bundleId, deps.now),
            token,
            tokenTypeHint: "refresh_token",
          },
          deps.fetch,
        );
        counts.revoked++;
      } catch (error) {
        // Kept for the cron's retries (src/lib/provider-revocations.ts), like a deletion's.
        counts.failed++;
        const user = await db
          .prepare("SELECT email FROM user WHERE id = ?")
          .bind(row.userId)
          .first<{ email: string }>();
        await queueProviderRevocation(db, env, {
          provider: "apple",
          clientId: bundleId,
          token,
          tokenTypeHint: "refresh_token",
          userId: row.userId,
          email: user?.email ?? null,
          error: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
      }
    }
    const deleted = await db
      .prepare("DELETE FROM apple_grant WHERE appleClientId = ? RETURNING userId")
      .bind(bundleId)
      .all<{ userId: string }>();
    counts.deleted += deleted.results?.length ?? 0;
  }
  return counts;
}

/**
 * apps.remove: refused while any of the app's clients is enabled (disable is the switch, delete
 * the cleanup). Deletes its clients (tokens, consents, events URL, people links), its rows and its
 * redemption records, revokes the Apple tokens people got through it, and audits.
 */
export async function removeApp(
  ctx: Omit<AppWriteContext, "origin" | "redirects">,
  id: string,
  deps: RemoveAppDeps = {},
): Promise<RemoveAppResult> {
  const { db } = ctx;
  const app = await readApp(db, id);
  if (!app) {
    throw new AdminError(404, `No app ${id}.`);
  }
  const enabled: Array<string> = [];
  for (const clientId of unique([app.nativeClientId, app.webClientId])) {
    const row = await readClientRow(db, clientId);
    if (row && !row.disabled) {
      enabled.push(clientId);
    }
  }
  if (enabled.length > 0) {
    throw new AdminError(
      400,
      `Disable ${enabled.join(" and ")} first (bun run admin clients disable <clientId>, or Disable on /admin/clients): disable is the reversible off switch, remove is the cleanup.`,
    );
  }
  const clients: RemoveAppResult["clients"] = [];
  let redemptions = 0;
  for (const clientId of unique([app.nativeClientId, app.webClientId])) {
    const rows = await deleteClient(
      db,
      clientId,
      ctx.actorEmail,
      ctx.meta,
      (r) =>
        `Deleted with app ${app.id}: ${r.accessTokens} access token(s), ${r.refreshTokens} refresh token(s), ${r.consents} consent(s)`,
    );
    await deleteClientEventRows(db, clientId);
    const gone = await db
      .prepare("DELETE FROM token_exchange_redemption WHERE clientId = ? RETURNING key")
      .bind(clientId)
      .all<{ key: string }>();
    redemptions += gone.results?.length ?? 0;
    if (rows) {
      clients.push({ clientId, ...rows });
    }
  }
  const appleGrants = await dropAppleGrants(db, app.ios?.apple ? [app.ios.bundleId] : [], ctx.env, {
    ...deps,
    appleSettings: deps.appleSettings ?? ctx.appleSettings,
  });
  await db.prepare("DELETE FROM app_platform WHERE appId = ?").bind(app.id).run();
  await db.prepare("DELETE FROM app WHERE id = ?").bind(app.id).run();
  await logAudit(db, {
    action: APP_AUDIT_ACTIONS.removed,
    actorEmail: ctx.actorEmail,
    target: app.id,
    detail: `Removed app ${app.name} (${describePlatforms(app)}): ${clients.length} client(s), ${redemptions} token-exchange record(s), ${appleGrants.revoked} Apple token(s) revoked${appleGrants.failed ? `, ${appleGrants.failed} could not be revoked` : ""}`,
    meta: ctx.meta,
  });
  return {
    ok: true,
    id: app.id,
    name: app.name,
    clients,
    redemptions,
    appleGrants,
    steps: toNumberedSteps(appRemovalGuide(app)),
  };
}

// ── apps.check ────────────────────────────────────────────────────────────────────

export interface CheckAppDeps {
  fetch?: AppleFetch;
  appleSettings?: AppleSettings | null;
  now?: number;
}

/** The Remy ID side of the app, then Apple per bundle id with Sign in with Apple on. */
export async function checkApp(
  db: D1DatabaseLike,
  id: string,
  env: unknown,
  deps: CheckAppDeps = {},
): Promise<AppCheck> {
  const app = await readApp(db, id);
  if (!app) {
    throw new AdminError(404, `No app ${id}.`);
  }
  const settings = deps.appleSettings === undefined ? readAppleSettings(env) : deps.appleSettings;
  const view = await appView(db, app, env, settings);
  const checks: AppCheck["checks"] = view.clients.map((client) => ({
    subject: `${client.kind === "native" ? "App" : "Web"} client ${client.clientId}`,
    status: client.state === "ok" ? "ok" : client.state === "disabled" ? "warn" : "missing",
    message: client.detail,
  }));
  if (app.ios?.apple) {
    const subject = `Apple: ${app.ios.bundleId}`;
    if (!settings) {
      checks.push({
        subject,
        status: "missing",
        message: "Sign in with Apple isn't set up on Remy ID (bun run setup apple).",
      });
    } else {
      const result = await probeAppleBundleId(settings, app.ios.bundleId, {
        fetch: deps.fetch,
        now: deps.now,
      });
      checks.push({
        subject,
        status: result === "valid" ? "ok" : result === "unknown" ? "warn" : "missing",
        message:
          result === "valid"
            ? "Apple accepts Remy ID's key for this bundle id"
            : result === "invalid_client"
              ? "Apple refuses Remy ID's key for this bundle id: turn on Sign in with Apple for the App ID and group it with Remy ID's primary App ID"
              : result === "bad_key"
                ? "Remy ID's Apple key can't sign for it (bun run setup apple)"
                : "Apple's answer was unclear; try again",
      });
    }
  }
  for (const clientId of view.googleAuthorizedParties) {
    checks.push({
      subject: `Google: ${clientId}`,
      status: "warn",
      message:
        "Not probed: Google can't be asked about an Android or iOS client without a signed app (check in Google Cloud).",
    });
  }
  for (const problem of view.problems.filter(
    (p) => !p.startsWith("App client") && !p.startsWith("Web client"),
  )) {
    checks.push({ subject: "Remy ID", status: "missing", message: problem });
  }
  return { id: app.id, ok: checks.every((c) => c.status !== "missing"), checks };
}

// ── Token-exchange records ────────────────────────────────────────────────────────

/**
 * Records a redeemed provider token (key = SHA-256(iss|sub|nonce)); false when it was redeemed
 * before. Expired records go first, so the table holds only the last ten minutes or so.
 */
export async function claimRedemption(
  db: D1DatabaseLike,
  key: string,
  clientId: string,
  expiresAt: number,
  now = Date.now(),
): Promise<boolean> {
  await db.prepare("DELETE FROM token_exchange_redemption WHERE expiresAt < ?").bind(now).run();
  const inserted = await db
    .prepare(
      "INSERT INTO token_exchange_redemption (key, clientId, expiresAt) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING RETURNING key",
    )
    .bind(key, clientId, expiresAt)
    .all<{ key: string }>();
  return (inserted.results?.length ?? 0) > 0;
}

/** Keeps a person's Apple refresh token for one Apple client id (encrypted by the caller). */
export async function saveAppleGrant(
  db: D1DatabaseLike,
  row: { userId: string; appleClientId: string; refreshToken: string },
  now = Date.now(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO apple_grant (userId, appleClientId, refreshToken, updatedAt) VALUES (?, ?, ?, ?)
       ON CONFLICT(userId, appleClientId) DO UPDATE SET refreshToken = excluded.refreshToken, updatedAt = excluded.updatedAt`,
    )
    .bind(row.userId, row.appleClientId, row.refreshToken, now)
    .run();
}

/** Setup progress: the apps with their problems, for setup.status and the doctor. */
export function summarizeApps(apps: ReadonlyArray<AppView>): {
  count: number;
  problems: Array<string>;
} {
  return {
    count: apps.length,
    problems: apps.flatMap((app) => app.problems.map((p) => `${app.id}: ${p}`)),
  };
}
