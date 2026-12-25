// The "add app" item (plans/mobile-sign-in.md): one row per Remy app with its Remy ID clients and its
// phone identities, behind the apps.* procedures (src/contract/apps.ts, src/app/routers/apps.ts) and
// read by the token-exchange grant (src/lib/token-exchange.ts) and Apple's notices
// (src/lib/apple-notifications.ts). Nothing about an app is hardcoded anywhere else.
//
// What is typed in: the app's key and name, its bundle id / package / desktop loopback, which sign-in
// methods are on, and its web client's redirects. Everything else is derived (deriveApp): the native
// client's redirect URIs and grants, the audiences the grant accepts, and the app's resource
// (`api://<id>`, the `aud` of its JWT access tokens; src/lib/app-resource.ts). apps.add creates what
// apps.remove takes away; no app id is final yet, so changing one is apps.update (keeps the clients)
// or apps.remove + apps.add. `firstParty` marks every client of the app first party (the `staff`
// claim, src/lib/staff-claim.ts): off for a new app, as for any new client, unless staff say so.
//
// On Void's `db` (plans/typed-data.md): the registry is `app` / `app_platform` in @schema, each
// write of an app one `db.batch`. What a stale read would get wrong reads the D1 primary
// (src/lib/primary-db.ts): the clients' state in Better Auth's `oauthClient` (written right before
// it is read back), the Apple refresh tokens a removal revokes, and the token-exchange records.
import {
  oauthClientResourceTable,
  oauthClientTable,
  oauthResourceTable,
  userTable,
} from "@auth-schema";
import { app as appTable, appPlatform, appleGrant, tokenExchangeRedemption } from "@schema";
import { symmetricDecrypt } from "better-auth/crypto";
import { and, asc, db, eq, inArray, lt, ne, notInArray, or } from "void/db";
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
import { APP_ACCESS_TOKEN_SECONDS, appResource } from "./app-resource";
import type { RedirectContext } from "./admin";
import {
  appleClientSecret,
  isAppleIdentifier,
  probeAppleBundleId,
  readAppleSettings,
  revokeAppleToken,
} from "./apple-protocol";
import type { AppleFetch, AppleSettings } from "./apple-protocol";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { queueProviderRevocation } from "./provider-revocations";
import { recordAudit } from "./audit";
import type { AuditNote, RequestMeta } from "./audit";
import { TOKEN_EXCHANGE_GRANT, deleteClient, registerClient } from "./clients";
import { readClientFirstParty, setClientFirstParty } from "./policy";
import { primaryDb } from "./primary-db";
import { DOCTOR_COMMAND } from "./setup-checklist";
import { googleClientsUrl, toNumberedSteps } from "./setup-providers";
import type { GuideStep } from "./setup-providers";
import { deleteClientEventRows, parseEventsUriInput, saveClientEventsUri } from "./security-events";
import { OIDC_SCOPES } from "./scopes";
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

type AppRow = typeof appTable.$inferSelect;
type PlatformRow = typeof appPlatform.$inferSelect;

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

/** Every registered app, by id. */
export async function readApps(): Promise<Array<RegisteredApp>> {
  const [apps, platforms] = await db.batch([
    db.select().from(appTable).orderBy(asc(appTable.id)),
    db.select().from(appPlatform),
  ]);
  return apps.map((row) => toApp(row, platforms));
}

export async function readApp(id: string): Promise<RegisteredApp | null> {
  const [[row], platforms] = await db.batch([
    db.select().from(appTable).where(eq(appTable.id, id)).limit(1),
    db.select().from(appPlatform).where(eq(appPlatform.appId, id)),
  ]);
  return row ? toApp(row, platforms) : null;
}

/** The app whose native client this is (the token-exchange grant's step 2), or null. */
export async function appForNativeClient(clientId: string): Promise<RegisteredApp | null> {
  const [row] = await db
    .select({ id: appTable.id })
    .from(appTable)
    .where(eq(appTable.nativeClientId, clientId))
    .limit(1);
  return row ? readApp(row.id) : null;
}

/**
 * Bundle ids with native Sign in with Apple on, across every app: the `aud` values Apple's
 * notices about native sign-ins carry (src/lib/apple-notifications.ts). Empty when the registry
 * can't be read: setup.status and Apple's notices never fail on it.
 */
export async function registryAppleBundleIds(): Promise<Array<string>> {
  try {
    const rows = await db
      .select({ identifier: appPlatform.identifier })
      .from(appPlatform)
      .where(and(eq(appPlatform.platform, "ios"), eq(appPlatform.apple, 1)))
      .orderBy(asc(appPlatform.identifier));
    return rows.map((row) => row.identifier);
  } catch {
    return [];
  }
}

/** clients.delete: an app no longer points at a client that is gone (apps.add creates it again). */
export async function forgetAppClient(clientId: string): Promise<void> {
  try {
    const now = Date.now();
    await db.batch([
      db
        .update(appTable)
        .set({ webClientId: null, updatedAt: now })
        .where(eq(appTable.webClientId, clientId)),
      db
        .update(appTable)
        .set({ nativeClientId: null, updatedAt: now })
        .where(eq(appTable.nativeClientId, clientId)),
      db.delete(tokenExchangeRedemption).where(eq(tokenExchangeRedemption.clientId, clientId)),
    ]);
  } catch {
    // The client is already deleted: an app still naming it shows it as missing (apps.list).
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

/** The Remy ID side of a client, from the primary: registerClient wrote it just before. */
async function readClientRow(clientId: string) {
  const [row] = await primaryDb()
    .select({
      clientId: oauthClientTable.clientId,
      disabled: oauthClientTable.disabled,
      redirectUris: oauthClientTable.redirectUris,
      grantTypes: oauthClientTable.grantTypes,
      tokenEndpointAuthMethod: oauthClientTable.tokenEndpointAuthMethod,
    })
    .from(oauthClientTable)
    .where(eq(oauthClientTable.clientId, clientId))
    .limit(1);
  return row ?? null;
}

function sameSet(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  const left = new Set(a);
  return left.size === new Set(b).size && b.every((v) => left.has(v));
}

async function clientStates(
  app: RegisteredApp,
  derived: DerivedApp,
): Promise<Array<AppClientState>> {
  const states: Array<AppClientState> = [];
  if (app.nativeClientId) {
    const row = await readClientRow(app.nativeClientId);
    if (!row) {
      states.push({
        clientId: app.nativeClientId,
        kind: "native",
        state: "missing",
        detail: `deleted outside apps.*: \`${APP_COMMAND} add ${app.id} …\` registers it again`,
        firstParty: false,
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
        firstParty: await readClientFirstParty(app.nativeClientId),
      });
    }
  }
  if (app.webClientId) {
    const row = await readClientRow(app.webClientId);
    states.push({
      clientId: app.webClientId,
      kind: "web",
      state: !row ? "missing" : row.disabled ? "disabled" : "ok",
      detail: !row
        ? `deleted outside apps.*: \`${APP_COMMAND} add ${app.id} --web-redirect …\` registers it again`
        : row.disabled
          ? "disabled"
          : "enabled",
      firstParty: row ? await readClientFirstParty(app.webClientId) : false,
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
  app: RegisteredApp,
  env: unknown,
  appleSettings: AppleSettings | null = readAppleSettings(env),
): Promise<AppView> {
  const derived = deriveApp(app, googleWebClientId(env));
  const clients = await clientStates(app, derived);
  const resource = appResource(app.id);
  const [resourceRow] = await primaryDb()
    .select({ id: oauthResourceTable.id })
    .from(oauthResourceTable)
    .where(eq(oauthResourceTable.identifier, resource))
    .limit(1);
  return {
    ...app,
    redirectUris: derived.redirectUris,
    grantTypes: derived.grantTypes,
    appleAudiences: derived.appleAudiences,
    googleAudiences: derived.googleAudiences,
    googleAuthorizedParties: derived.googleAuthorizedParties,
    resource,
    clients,
    firstParty: clients.length > 0 && clients.every((client) => client.firstParty),
    problems: [
      ...appProblems(app, clients, env, appleSettings !== null),
      ...(resourceRow
        ? []
        : [
            `No access-token resource ${resource} yet (added before JWT access tokens): ${APP_COMMAND} update ${app.id} --name "${app.name}" creates it.`,
          ]),
    ],
  };
}

export async function listApps(
  env: unknown,
  appleSettings: AppleSettings | null = readAppleSettings(env),
): Promise<{ apps: Array<AppView> }> {
  const apps = await readApps();
  return { apps: await Promise.all(apps.map((app) => appView(app, env, appleSettings))) };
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
  appId: string,
  identifiers: ReadonlyArray<string>,
): Promise<void> {
  if (identifiers.length === 0) {
    return;
  }
  const owners = await db
    .select({ appId: appPlatform.appId, identifier: appPlatform.identifier })
    .from(appPlatform)
    .where(and(inArray(appPlatform.identifier, [...identifiers]), ne(appPlatform.appId, appId)));
  for (const identifier of identifiers) {
    const owner = owners.find((row) => row.identifier === identifier);
    if (owner) {
      throw new AdminError(
        400,
        `${identifier} already belongs to app ${owner.appId}: a bundle id or package is one app's.`,
      );
    }
  }
}

/** A client id belongs to one app only, and never to Remy ID's own MCP client. */
async function assertClientIdFree(appId: string, clientId: string): Promise<void> {
  if (clientId === REMY_ID_MCP_CLIENT_ID) {
    throw new AdminError(400, `${clientId} is Remy ID's MCP client, not an app's.`);
  }
  const [owner] = await db
    .select({ id: appTable.id })
    .from(appTable)
    .where(
      and(
        or(eq(appTable.webClientId, clientId), eq(appTable.nativeClientId, clientId)),
        ne(appTable.id, appId),
      ),
    )
    .limit(1);
  if (owner) {
    throw new AdminError(400, `Client ${clientId} already belongs to app ${owner.id}.`);
  }
}

// ── Writes ────────────────────────────────────────────────────────────────────────

function platformRows(app: RegisteredApp): Array<typeof appPlatform.$inferInsert> {
  const rows: Array<typeof appPlatform.$inferInsert> = [];
  if (app.ios) {
    rows.push({
      appId: app.id,
      platform: "ios",
      identifier: app.ios.bundleId,
      apple: app.ios.apple ? 1 : 0,
      googleClientIds: JSON.stringify(app.ios.googleIosClientId ? [app.ios.googleIosClientId] : []),
      certSha1s: "[]",
    });
  }
  if (app.android) {
    rows.push({
      appId: app.id,
      platform: "android",
      identifier: app.android.packageName,
      apple: 0,
      googleClientIds: JSON.stringify(app.android.googleClientIds),
      certSha1s: JSON.stringify(app.android.certSha1s),
    });
  }
  return rows;
}

/** The app row and its platforms, in one batch: never an app with half its platforms. */
async function writeApp(app: RegisteredApp): Promise<void> {
  const row = {
    name: app.name,
    webClientId: app.webClientId,
    nativeClientId: app.nativeClientId,
    desktopLoopback: app.desktop === null ? null : app.desktop.loopback ? 1 : 0,
    updatedAt: app.updatedAt,
  };
  const platforms = platformRows(app);
  await db.batch([
    db
      .insert(appTable)
      .values({ id: app.id, createdAt: app.createdAt, ...row })
      .onConflictDoUpdate({ target: appTable.id, set: row }),
    db.delete(appPlatform).where(eq(appPlatform.appId, app.id)),
    ...(platforms.length > 0 ? [db.insert(appPlatform).values(platforms)] : []),
  ]);
}

/**
 * The app's resource (src/lib/app-resource.ts): the `oauthResource` row oauth-provider issues JWT
 * access tokens for (short-lived, OIDC scopes only), linked to exactly the app's clients, which the
 * gate (src/lib/app-resource-gate.ts) and introspection (the web client may introspect the native
 * client's tokens, RFC 7662) read. One batch; apps.remove deletes the row and with it the links.
 */
async function syncAppResource(app: RegisteredApp, now: number): Promise<void> {
  const identifier = appResource(app.id);
  const clientIds = unique([app.nativeClientId, app.webClientId]);
  const policy = {
    name: app.name,
    accessTokenTtl: APP_ACCESS_TOKEN_SECONDS,
    allowedScopes: [...OIDC_SCOPES],
    disabled: false,
    updatedAt: new Date(now),
  };
  await db.batch([
    db
      .insert(oauthResourceTable)
      .values({ id: crypto.randomUUID(), identifier, createdAt: new Date(now), ...policy })
      .onConflictDoUpdate({ target: oauthResourceTable.identifier, set: policy }),
    db
      .delete(oauthClientResourceTable)
      .where(
        and(
          eq(oauthClientResourceTable.resourceId, identifier),
          notInArray(oauthClientResourceTable.clientId, clientIds),
        ),
      ),
    ...(clientIds.length > 0
      ? [
          db
            .insert(oauthClientResourceTable)
            .values(
              clientIds.map((clientId) => ({
                id: crypto.randomUUID(),
                clientId,
                resourceId: identifier,
                createdAt: new Date(now),
              })),
            )
            .onConflictDoNothing(),
        ]
      : []),
  ]);
}

/**
 * Registers (or re-syncs) the native client through clients.register's code, then sets its
 * derived grants: registerClient writes only the base ones.
 */
async function syncNativeClient(
  app: RegisteredApp,
  derived: DerivedApp,
  actorEmail: string | null,
  meta: RequestMeta,
  redirects: RedirectContext,
  note: AuditNote | undefined,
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
    note,
  );
  await db
    .update(oauthClientTable)
    .set({ grantTypes: derived.grantTypes })
    .where(eq(oauthClientTable.clientId, app.nativeClientId));
  return result.outcome === "created" ? "created" : "updated";
}

/**
 * apps.add / apps.update `firstParty`: marks every client the app has (the `staff` claim follows,
 * src/lib/staff-claim.ts). Returns the audit words, or "" when nothing changed.
 */
async function syncFirstParty(
  app: RegisteredApp,
  firstParty: boolean | undefined,
): Promise<string> {
  if (firstParty === undefined) {
    return "";
  }
  const changed: Array<string> = [];
  for (const clientId of unique([app.nativeClientId, app.webClientId])) {
    if (!(await readClientRow(clientId))) {
      continue;
    }
    if ((await readClientFirstParty(clientId)) !== firstParty) {
      await setClientFirstParty(clientId, firstParty);
      changed.push(clientId);
    }
  }
  return changed.length > 0
    ? `; first party ${firstParty ? "on" : "off"} for ${changed.join(", ")}`
    : "";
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
  "remy-id": { issuer: string; clientId: string | null; resource: string; nativeApple?: boolean };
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
      resource: appResource(app.id),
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
    resource: appResource(app.id),
    tauriConf: JSON.stringify(plugins, null, 2),
  };
}

// ── apps.add / apps.update / apps.remove ──────────────────────────────────────────

export interface AppWriteContext {
  env: unknown;
  actorEmail: string | null;
  meta: RequestMeta;
  /** The procedure's audit note (src/app/rpc.ts): the clients it registers go on the app's row. */
  audit?: AuditNote;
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
  const redirects = ctx.redirects ?? PRODUCTION_REDIRECTS;
  const now = ctx.now ?? Date.now();
  const existing = await readApp(input.id);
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
  await assertIdentifiersFree(app.id, unique([app.ios?.bundleId, app.android?.packageName]));
  for (const clientId of unique([app.nativeClientId, app.webClientId])) {
    await assertClientIdFree(app.id, clientId);
  }
  const derived = deriveApp(app, googleWebClientId(ctx.env));

  // Clients first: a refused redirect leaves no row behind.
  if (app.nativeClientId && (input.native || existing?.nativeClientId)) {
    await syncNativeClient(app, derived, ctx.actorEmail, ctx.meta, redirects, ctx.audit);
    if (nativeEvents !== undefined) {
      await saveClientEventsUri(
        { clientId: app.nativeClientId, name: app.name, eventsUri: nativeEvents },
        ctx.actorEmail,
        ctx.meta,
        ctx.audit,
      );
    }
  }
  let webClientSecret: string | null = null;
  if (input.web && app.webClientId) {
    const web = await registerClient(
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
      ctx.audit,
    );
    webClientSecret = web.clientSecret;
    if (webEvents !== undefined) {
      await saveClientEventsUri(
        { clientId: app.webClientId, name: app.name, eventsUri: webEvents },
        ctx.actorEmail,
        ctx.meta,
        ctx.audit,
      );
    }
  }
  const firstPartyNote = await syncFirstParty(app, input.firstParty);
  await writeApp(app);
  await syncAppResource(app, now);
  await recordAudit(ctx.audit, {
    action: existing ? APP_AUDIT_ACTIONS.updated : APP_AUDIT_ACTIONS.added,
    actorEmail: ctx.actorEmail,
    target: app.id,
    detail: `${existing ? "Updated" : "Added"} app ${app.name}: ${describePlatforms(app)}; clients ${unique([app.nativeClientId, app.webClientId]).join(", ")}${firstPartyNote}`,
    meta: ctx.meta,
  });
  return {
    outcome: existing ? "updated" : "created",
    app: await appView(app, ctx.env, ctx.appleSettings ?? readAppleSettings(ctx.env)),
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
  const existing = await readApp(input.id);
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
  await assertIdentifiersFree(app.id, unique([app.ios?.bundleId, app.android?.packageName]));
  const derived = deriveApp(app, googleWebClientId(ctx.env));
  if (app.nativeClientId && (platformsChanged || input.name !== undefined)) {
    await syncNativeClient(
      app,
      derived,
      ctx.actorEmail,
      ctx.meta,
      ctx.redirects ?? PRODUCTION_REDIRECTS,
      ctx.audit,
    );
  }
  if (app.nativeClientId && eventsUri !== undefined) {
    await saveClientEventsUri(
      { clientId: app.nativeClientId, name: app.name, eventsUri },
      ctx.actorEmail,
      ctx.meta,
      ctx.audit,
    );
  }
  const firstPartyNote = await syncFirstParty(app, input.firstParty);
  await writeApp(app);
  await syncAppResource(app, app.updatedAt);
  await recordAudit(ctx.audit, {
    action: APP_AUDIT_ACTIONS.updated,
    actorEmail: ctx.actorEmail,
    target: app.id,
    detail: `Updated app ${app.name}: ${describePlatforms(app)}${firstPartyNote}`,
    meta: ctx.meta,
  });
  return {
    app: await appView(app, ctx.env, ctx.appleSettings ?? readAppleSettings(ctx.env)),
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

/**
 * Revokes at Apple the Apple refresh tokens people got through these bundle ids (read from the
 * primary: a token stored a moment ago is revoked too); removeApp then deletes the rows.
 */
async function revokeAppleGrants(
  bundleIds: ReadonlyArray<string>,
  env: unknown,
  deps: RemoveAppDeps,
): Promise<{ revoked: number; failed: number }> {
  const counts = { revoked: 0, failed: 0 };
  if (bundleIds.length === 0) {
    return counts;
  }
  const settings = deps.appleSettings === undefined ? readAppleSettings(env) : deps.appleSettings;
  const secret = readStringProp(env, "BETTER_AUTH_SECRET");
  for (const bundleId of bundleIds) {
    const rows = await primaryDb()
      .select({ userId: appleGrant.userId, refreshToken: appleGrant.refreshToken })
      .from(appleGrant)
      .where(eq(appleGrant.appleClientId, bundleId));
    for (const row of rows) {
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
        const [user] = await primaryDb()
          .select({ email: userTable.email })
          .from(userTable)
          .where(eq(userTable.id, row.userId))
          .limit(1);
        await queueProviderRevocation(env, {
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
  }
  return counts;
}

/**
 * apps.remove: refused while any of the app's clients is enabled (disable is the switch, delete
 * the cleanup). Deletes its clients (tokens, consents, events URL, people links), its rows, its
 * resource and its redemption records, revokes the Apple tokens people got through it, and audits.
 */
export async function removeApp(
  ctx: Omit<AppWriteContext, "origin" | "redirects">,
  id: string,
  deps: RemoveAppDeps = {},
): Promise<RemoveAppResult> {
  const app = await readApp(id);
  if (!app) {
    throw new AdminError(404, `No app ${id}.`);
  }
  const clientIds = unique([app.nativeClientId, app.webClientId]);
  const enabled: Array<string> = [];
  for (const clientId of clientIds) {
    const row = await readClientRow(clientId);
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
  for (const clientId of clientIds) {
    const rows = await deleteClient(
      clientId,
      ctx.actorEmail,
      ctx.meta,
      (r) =>
        `Deleted with app ${app.id}: ${r.accessTokens} access token(s), ${r.refreshTokens} refresh token(s), ${r.consents} consent(s)`,
      ctx.audit,
    );
    await deleteClientEventRows(clientId);
    if (rows) {
      clients.push({ clientId, ...rows });
    }
  }
  const bundleIds = app.ios?.apple ? [app.ios.bundleId] : [];
  const revoked = await revokeAppleGrants(bundleIds, ctx.env, {
    ...deps,
    appleSettings: deps.appleSettings ?? ctx.appleSettings,
  });
  // Its redemption records, the Apple tokens just revoked, and the registry rows: all or nothing.
  const [redeemed, grantsGone] = await db.batch([
    db
      .delete(tokenExchangeRedemption)
      .where(inArray(tokenExchangeRedemption.clientId, clientIds))
      .returning({ key: tokenExchangeRedemption.key }),
    db
      .delete(appleGrant)
      .where(inArray(appleGrant.appleClientId, bundleIds))
      .returning({ userId: appleGrant.userId }),
    db.delete(appPlatform).where(eq(appPlatform.appId, app.id)),
    db.delete(appTable).where(eq(appTable.id, app.id)),
    // Its resource, and with it the links: tokens already issued for it stay valid at the app's
    // API until they expire (APP_ACCESS_TOKEN_SECONDS), but Remy ID no longer accepts them.
    db.delete(oauthResourceTable).where(eq(oauthResourceTable.identifier, appResource(app.id))),
  ]);
  const redemptions = redeemed.length;
  const appleGrants = { ...revoked, deleted: grantsGone.length };
  await recordAudit(ctx.audit, {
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
  id: string,
  env: unknown,
  deps: CheckAppDeps = {},
): Promise<AppCheck> {
  const app = await readApp(id);
  if (!app) {
    throw new AdminError(404, `No app ${id}.`);
  }
  const settings = deps.appleSettings === undefined ? readAppleSettings(env) : deps.appleSettings;
  const view = await appView(app, env, settings);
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
 * before. Expired records go first, so the table holds only the last ten minutes or so. On the
 * primary, in one batch: a lagging replica must never let a token through twice.
 */
export async function claimRedemption(
  key: string,
  clientId: string,
  expiresAt: number,
  now = Date.now(),
): Promise<boolean> {
  const primary = primaryDb();
  const [, inserted] = await primary.batch([
    primary.delete(tokenExchangeRedemption).where(lt(tokenExchangeRedemption.expiresAt, now)),
    primary
      .insert(tokenExchangeRedemption)
      .values({ key, clientId, expiresAt })
      .onConflictDoNothing({ target: tokenExchangeRedemption.key })
      .returning({ key: tokenExchangeRedemption.key }),
  ]);
  return inserted.length > 0;
}

/** Keeps a person's Apple refresh token for one Apple client id (encrypted by the caller). */
export async function saveAppleGrant(
  row: { userId: string; appleClientId: string; refreshToken: string },
  now = Date.now(),
): Promise<void> {
  await db
    .insert(appleGrant)
    .values({ ...row, updatedAt: now })
    .onConflictDoUpdate({
      target: [appleGrant.userId, appleGrant.appleClientId],
      set: { refreshToken: row.refreshToken, updatedAt: now },
    });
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
