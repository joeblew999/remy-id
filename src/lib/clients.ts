// OAuth client registry logic shared by REST (src/routes/api/clients.ts) and oRPC
// (src/app/routers/clients.ts): list, register/upsert, update/rotate, delete. Moved verbatim from the REST
// route so every surface gets identical validation, audit events and responses.
// Supports web (confidential), native (public PKCE, RFC 8252 reverse-DNS redirects), and
// service (narrow client_credentials M2M) clients, plus per-client staffOnly gating.
import { REGISTER_CLIENT_DEFAULTS } from "../contract/admin";
import type {
  DeleteClientResult,
  OAuthClient,
  RegisterClientInput,
  RegisterClientResult,
  UpdateClientInput,
  UpdateClientResult,
} from "../contract/admin";
import {
  AdminError,
  PRODUCTION_REDIRECTS,
  deriveLaunchUrl,
  safeParseStringArray,
  validateClientCredentialsScopes,
  validateRedirectUri,
} from "./admin";
import type { AppClientType, D1DatabaseLike, RedirectContext } from "./admin";
import {
  AUDIT_ACTIONS,
  CLIENT_ACCESS_LABEL,
  CLIENT_TYPE_LABEL,
  clientDeleteBlocker,
} from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import {
  getClientPolicyMap,
  getTestSignInClients,
  isClientStaffOnly,
  readClientTestSignIn,
  setClientStaffOnly,
  setClientTestSignIn,
} from "./policy";

interface OAuthClientRow {
  clientId: string;
  name: string | null;
  disabled: number | boolean | null;
  skipConsent: number | boolean | null;
  applicationType: string | null;
  grantTypes: string | null;
  redirectUris: string | null;
  postLogoutRedirectUris: string | null;
  scopes: string | null;
  clientCredentialsScopes: string | null;
  createdAt: number | string | null;
  updatedAt: number | string | null;
}

const CLIENT_COLUMNS = `clientId, name, disabled, skipConsent, applicationType, grantTypes,
              redirectUris, postLogoutRedirectUris, scopes, clientCredentialsScopes,
              createdAt, updatedAt`;

function normalizeClientType(
  raw: string | null | undefined,
  grantTypes: Array<string>,
): AppClientType {
  if (raw === "native") {
    return "native";
  }
  if (raw === "service" || (grantTypes.length === 1 && grantTypes[0] === "client_credentials")) {
    return "service";
  }
  return "web";
}

/**
 * RFC 8693 token exchange (src/lib/token-exchange.ts): on a native client only, and only when its
 * app was added through "add app" with a sign-in provider on (src/lib/app-registry.ts).
 */
export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const padded = value
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(value.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function hashClientSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return toBase64Url(new Uint8Array(digest));
}

function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

/** Validates every URI for the client type and de-duplicates; throws AdminError(400) on the first bad one. */
function validateUriList(
  uris: Array<string>,
  applicationType: AppClientType,
  context: RedirectContext,
): Array<string> {
  const validated: Array<string> = [];
  for (const raw of uris) {
    const check = validateRedirectUri(raw, applicationType, context);
    if (!check.ok) {
      throw new AdminError(400, check.reason);
    }
    validated.push(check.uri);
  }
  return [...new Set(validated)];
}

function validateM2mScopes(scopes: Array<string>): Array<string> {
  const check = validateClientCredentialsScopes(scopes);
  if (!check.ok) {
    throw new AdminError(400, check.reason);
  }
  return check.scopes;
}

function defaultPostLogoutUris(redirectUris: Array<string>): Array<string> {
  const origins: Array<string> = [];
  for (const uri of redirectUris) {
    try {
      const parsed = new URL(uri);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        origins.push(`${parsed.origin}/`);
      }
    } catch {
      // Skip non-URL values.
    }
  }
  return [...new Set(origins)];
}

function serializeClient(
  row: OAuthClientRow,
  staffOnly: boolean,
  testSignIn: boolean,
): OAuthClient {
  const redirectUris = safeParseStringArray(row.redirectUris);
  const postLogoutRedirectUris = safeParseStringArray(row.postLogoutRedirectUris);
  const scopes = safeParseStringArray(row.scopes);
  const grantTypes = safeParseStringArray(row.grantTypes);
  const clientCredentialsScopes = safeParseStringArray(row.clientCredentialsScopes);
  const applicationType = normalizeClientType(row.applicationType, grantTypes);
  return {
    clientId: row.clientId,
    name: row.name?.trim() || row.clientId,
    applicationType,
    disabled: Boolean(row.disabled),
    skipConsent: Boolean(row.skipConsent),
    staffOnly: applicationType === "service" ? false : staffOnly,
    testSignIn: applicationType === "service" ? false : testSignIn,
    redirectUris,
    postLogoutRedirectUris,
    scopes,
    clientCredentialsScopes,
    grantTypes,
    // Only a web client has a site to open; a native app's redirects are its own scheme or loopback.
    launchUrl:
      applicationType === "web" ? deriveLaunchUrl(postLogoutRedirectUris, redirectUris) : null,
    createdAt: row.createdAt ? Number(row.createdAt) : null,
    updatedAt: row.updatedAt ? Number(row.updatedAt) : null,
  };
}

/** Every registered client, name order, with its staff-only policy. */
export async function listClients(db: D1DatabaseLike): Promise<{ clients: Array<OAuthClient> }> {
  const [res, policyMap, testSignIn] = await Promise.all([
    db
      .prepare(
        `SELECT ${CLIENT_COLUMNS}
         FROM oauthClient
         ORDER BY name ASC, createdAt DESC`,
      )
      .all<OAuthClientRow>(),
    getClientPolicyMap(db),
    getTestSignInClients(db),
  ]);
  return {
    clients: (res.results ?? []).map((row) =>
      serializeClient(row, policyMap.get(row.clientId) ?? false, testSignIn.has(row.clientId)),
    ),
  };
}

interface ClientShape {
  redirectUris: Array<string>;
  postLogoutRedirectUris: Array<string>;
  scopes: Array<string>;
  clientCredentialsScopes: Array<string>;
  grantTypes: Array<string>;
  responseTypes: Array<string>;
  requirePKCE: number;
  tokenEndpointAuthMethod: string;
  dbApplicationType: string;
}

/** An existing client as `registerClient` needs it to keep what the caller did not send. */
interface StoredClient {
  row: OAuthClientRow;
  applicationType: AppClientType;
  staffOnly: boolean;
  testSignIn: boolean;
}

async function findStoredClient(
  db: D1DatabaseLike,
  clientId: string,
): Promise<StoredClient | null> {
  const row = await db
    .prepare(`SELECT ${CLIENT_COLUMNS} FROM oauthClient WHERE clientId = ?`)
    .bind(clientId)
    .first<OAuthClientRow>();
  if (!row) {
    return null;
  }
  return {
    row,
    applicationType: normalizeClientType(row.applicationType, safeParseStringArray(row.grantTypes)),
    staffOnly: await isClientStaffOnly(db, clientId),
    testSignIn: await readClientTestSignIn(db, clientId),
  };
}

/** Explicit non-empty list wins, else the stored list, else the fallback. */
function pickList(
  explicit: ReadonlyArray<string> | undefined,
  stored: Array<string>,
  fallback: ReadonlyArray<string>,
): Array<string> {
  if (explicit && explicit.length > 0) {
    return [...explicit];
  }
  return stored.length > 0 ? stored : [...fallback];
}

/**
 * Shape for the client type. `stored` is the existing client on a re-sync/rotate (its scopes are
 * kept when the caller omits them) and null on create (omitted scopes take the defaults).
 */
function resolveClientShape(
  input: RegisterClientInput,
  applicationType: AppClientType,
  stored: StoredClient | null,
  context: RedirectContext,
): ClientShape {
  if (applicationType === "service") {
    const storedM2m = stored ? safeParseStringArray(stored.row.clientCredentialsScopes) : [];
    const scopes = validateM2mScopes(pickList(input.clientCredentialsScopes, storedM2m, []));
    return {
      redirectUris: [],
      postLogoutRedirectUris: [],
      scopes,
      clientCredentialsScopes: scopes,
      grantTypes: ["client_credentials"],
      responseTypes: [],
      requirePKCE: 0,
      tokenEndpointAuthMethod: "client_secret_basic",
      dbApplicationType: "service",
    };
  }
  if (input.redirectUris.length === 0) {
    throw new AdminError(400, "At least one redirect URI is required.");
  }
  const redirectUris = validateUriList(input.redirectUris, applicationType, context);
  // A web client logs out back to its origin; a native app gets only the ones it names (a loopback
  // origin such as http://127.0.0.1/ is never where an app lives: plans/native-apps.md).
  const postLogoutRedirectUris =
    input.postLogoutRedirectUris && input.postLogoutRedirectUris.length > 0
      ? validateUriList(input.postLogoutRedirectUris, applicationType, context)
      : applicationType === "native"
        ? []
        : defaultPostLogoutUris(redirectUris);
  const storedScopes = stored ? safeParseStringArray(stored.row.scopes) : [];
  return {
    redirectUris,
    postLogoutRedirectUris,
    scopes: pickList(input.scopes, storedScopes, REGISTER_CLIENT_DEFAULTS.scopes),
    clientCredentialsScopes: [],
    grantTypes: [
      "authorization_code",
      "refresh_token",
      // A native app's token exchange is switched on by "add app" (src/lib/app-registry.ts),
      // which sets it after registering: a re-sync through clients.register keeps it.
      ...(applicationType === "native" &&
      stored &&
      safeParseStringArray(stored.row.grantTypes).includes(TOKEN_EXCHANGE_GRANT)
        ? [TOKEN_EXCHANGE_GRANT]
        : []),
    ],
    responseTypes: ["code"],
    requirePKCE: 1,
    tokenEndpointAuthMethod: applicationType === "native" ? "none" : "client_secret_basic",
    dbApplicationType: applicationType,
  };
}

/** A new client's consent setting when the caller sends none (REGISTER_CLIENT_DEFAULTS). */
export function defaultSkipConsent(applicationType: AppClientType): boolean {
  return applicationType === "native"
    ? REGISTER_CLIENT_DEFAULTS.nativeSkipConsent
    : REGISTER_CLIENT_DEFAULTS.skipConsent;
}

/** Type for this registration: explicit, else the stored type, else the create default. */
function resolveApplicationType(
  input: RegisterClientInput,
  stored: StoredClient | null,
  clientId: string,
): AppClientType {
  if (!stored) {
    return input.applicationType ?? REGISTER_CLIENT_DEFAULTS.applicationType;
  }
  if (input.applicationType && input.applicationType !== stored.applicationType) {
    throw new AdminError(
      400,
      `Client ${clientId} is a ${CLIENT_TYPE_LABEL[stored.applicationType].toLowerCase()} client; re-registering cannot change its type to ${CLIENT_TYPE_LABEL[input.applicationType].toLowerCase()}.`,
    );
  }
  return stored.applicationType;
}

function sameScopes(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((scope) => right.has(scope));
}

/**
 * A client's registered scopes changed: end its issued access and refresh tokens (plans/scopes.md
 * R6). A refresh token holding a scope the client lost would fail anyway, and a token can't gain a
 * scope it was issued without; the app signs in again and gets the new set. Consents stay (Better
 * Auth asks again when an app wants a scope the person hasn't allowed). Returns the tokens ended.
 */
async function endTokensOnScopeChange(
  db: D1DatabaseLike,
  clientId: string,
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): Promise<number> {
  if (sameScopes(before, after)) {
    return 0;
  }
  let ended = 0;
  for (const table of ["oauthAccessToken", "oauthRefreshToken"] as const) {
    const result = await db
      .prepare(`DELETE FROM ${table} WHERE clientId = ? RETURNING id`)
      .bind(clientId)
      .all<{ id: string }>();
    ended += result.results?.length ?? 0;
  }
  return ended;
}

/** `; scopes changed, N tokens ended` for an audit detail, or nothing. */
function scopeChangeNote(
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
  ended: number,
) {
  return sameScopes(before, after) ? "" : `; scopes changed, ${ended} token(s) ended`;
}

/**
 * POST /api/clients and `clients.register`: create a client, or — when `clientId` already exists —
 * re-sync its metadata (`outcome: "updated"`) or rotate its secret (`rotate: true`).
 * Re-sync and rotate KEEP the stored type, scopes, skipConsent and staff-only policy unless the
 * caller sends them explicitly; only a create applies REGISTER_CLIENT_DEFAULTS (plans/alignment.md D2),
 * where a native client asks for consent and the others skip it (`defaultSkipConsent`).
 * New scopes end the client's issued tokens (endTokensOnScopeChange).
 */
export async function registerClient(
  db: D1DatabaseLike,
  input: RegisterClientInput,
  actorEmail: string | null,
  meta: RequestMeta,
  redirects: RedirectContext = PRODUCTION_REDIRECTS,
): Promise<RegisterClientResult> {
  const { name, rotate } = input;
  // A new random id cannot exist yet: validate before touching the database.
  const stored = input.clientId ? await findStoredClient(db, input.clientId) : null;
  const clientId = input.clientId ?? randomToken(24);
  const applicationType = resolveApplicationType(input, stored, clientId);
  const shape = resolveClientShape(input, applicationType, stored, {
    local: redirects.local,
    clientId,
  });
  const skipConsent =
    input.skipConsent ??
    (stored ? Boolean(stored.row.skipConsent) : defaultSkipConsent(applicationType));
  const staffOnly =
    applicationType === "service"
      ? false
      : (input.staffOnly ?? stored?.staffOnly ?? REGISTER_CLIENT_DEFAULTS.staffOnly);
  // Test sign-in only where an admin turns it on (N2): off on create, kept on re-sync.
  const testSignIn =
    applicationType === "service"
      ? false
      : (input.testSignIn ?? stored?.testSignIn ?? REGISTER_CLIENT_DEFAULTS.testSignIn);
  const accessNote =
    (staffOnly ? ` (${CLIENT_ACCESS_LABEL.staff.toLowerCase()})` : "") +
    (testSignIn && input.testSignIn !== undefined ? "; test sign-in on" : "") +
    (!testSignIn && stored?.testSignIn ? "; test sign-in off" : "");
  const now = Date.now();

  const isPublicClient = applicationType === "native";
  const sharedValues = [
    JSON.stringify(shape.redirectUris),
    JSON.stringify(shape.postLogoutRedirectUris),
    JSON.stringify(shape.scopes),
    JSON.stringify(shape.clientCredentialsScopes),
    skipConsent ? 1 : 0,
    shape.dbApplicationType,
    JSON.stringify(shape.grantTypes),
    JSON.stringify(shape.responseTypes),
    shape.requirePKCE,
    shape.tokenEndpointAuthMethod,
    now,
    clientId,
  ];

  if (stored && rotate && isPublicClient) {
    throw new AdminError(400, "Native public PKCE clients do not use a client secret.");
  }

  if (stored) {
    let clientSecret: string | null = null;
    if (rotate) {
      clientSecret = randomToken(32);
      await db
        .prepare(
          `UPDATE oauthClient
           SET name = ?, clientSecret = ?, redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?,
               clientCredentialsScopes = ?, skipConsent = ?, applicationType = ?,
               grantTypes = ?, responseTypes = ?, requirePKCE = ?, tokenEndpointAuthMethod = ?,
               updatedAt = ?
           WHERE clientId = ?`,
        )
        .bind(name, await hashClientSecret(clientSecret), ...sharedValues)
        .run();
    } else {
      await db
        .prepare(
          `UPDATE oauthClient
           SET name = ?, redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?,
               clientCredentialsScopes = ?, skipConsent = ?, applicationType = ?,
               grantTypes = ?, responseTypes = ?, requirePKCE = ?, tokenEndpointAuthMethod = ?,
               updatedAt = ?
           WHERE clientId = ?`,
        )
        .bind(name, ...sharedValues)
        .run();
    }
    // Only an explicit staffOnly / testSignIn changes the policy; otherwise the stored one stays.
    if (input.staffOnly !== undefined && applicationType !== "service") {
      await setClientStaffOnly(db, clientId, staffOnly);
    }
    if (input.testSignIn !== undefined && applicationType !== "service") {
      await setClientTestSignIn(db, clientId, testSignIn);
    }
    const storedScopes = safeParseStringArray(stored.row.scopes);
    const ended = await endTokensOnScopeChange(db, clientId, storedScopes, shape.scopes);
    const scopeNote = scopeChangeNote(storedScopes, shape.scopes, ended);
    await logAudit(db, {
      action: rotate ? AUDIT_ACTIONS.clientSecretRotated : AUDIT_ACTIONS.clientUpdated,
      actorEmail,
      target: clientId,
      detail: rotate
        ? `Rotated secret for ${name}${accessNote}${scopeNote}`
        : `Synced ${applicationType} metadata for ${name}${accessNote}${scopeNote}`,
      meta,
    });
    return rotate
      ? { outcome: "rotated", clientId, clientSecret }
      : { outcome: "updated", clientId, clientSecret: null };
  }

  const clientSecret = isPublicClient ? null : randomToken(32);
  const secretHash = clientSecret ? await hashClientSecret(clientSecret) : null;

  await db
    .prepare(
      `INSERT INTO oauthClient (
        id, clientId, clientSecret, disabled, skipConsent, enableEndSession,
        scopes, clientCredentialsScopes, createdAt, updatedAt, name,
        redirectUris, postLogoutRedirectUris, tokenEndpointAuthMethod, applicationType, grantTypes,
        responseTypes, requirePKCE, dpopBoundAccessTokens
      ) VALUES (?, ?, ?, 0, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .bind(
      crypto.randomUUID(),
      clientId,
      secretHash,
      skipConsent ? 1 : 0,
      JSON.stringify(shape.scopes),
      JSON.stringify(shape.clientCredentialsScopes),
      now,
      now,
      name,
      JSON.stringify(shape.redirectUris),
      JSON.stringify(shape.postLogoutRedirectUris),
      shape.tokenEndpointAuthMethod,
      shape.dbApplicationType,
      JSON.stringify(shape.grantTypes),
      JSON.stringify(shape.responseTypes),
      shape.requirePKCE,
    )
    .run();

  if (staffOnly) {
    await setClientStaffOnly(db, clientId, true);
  }
  if (testSignIn) {
    await setClientTestSignIn(db, clientId, true);
  }

  await logAudit(db, {
    action: AUDIT_ACTIONS.clientCreated,
    actorEmail,
    target: clientId,
    detail: `Registered ${applicationType} client ${name}${accessNote}`,
    meta,
  });

  return { outcome: "created", clientId, clientSecret };
}

/** PATCH /api/clients and `clients.update`: edit fields, enable/disable, set policy, or rotate. */
export async function updateClient(
  db: D1DatabaseLike,
  input: UpdateClientInput,
  actorEmail: string | null,
  meta: RequestMeta,
  redirects: RedirectContext = PRODUCTION_REDIRECTS,
): Promise<UpdateClientResult> {
  const {
    clientId,
    name,
    disabled,
    skipConsent,
    staffOnly,
    testSignIn,
    redirectUris,
    postLogoutRedirectUris,
    scopes,
    clientCredentialsScopes,
    rotate,
  } = input;
  const existing = await db
    .prepare(
      `SELECT ${CLIENT_COLUMNS}
       FROM oauthClient
       WHERE clientId = ?`,
    )
    .bind(clientId)
    .first<OAuthClientRow>();

  if (!existing) {
    throw new AdminError(404, `Client not found: ${clientId}`);
  }

  const existingGrantTypes = safeParseStringArray(existing.grantTypes);
  const applicationType = normalizeClientType(existing.applicationType, existingGrantTypes);

  if (rotate && applicationType === "native") {
    throw new AdminError(400, "Native public PKCE clients do not use a client secret.");
  }

  const uriContext: RedirectContext = { local: redirects.local, clientId };
  let nextRedirectUris = safeParseStringArray(existing.redirectUris);
  if (redirectUris !== undefined) {
    if (applicationType === "service") {
      nextRedirectUris = [];
    } else {
      if (redirectUris.length === 0) {
        throw new AdminError(400, "At least one redirect URI is required.");
      }
      nextRedirectUris = validateUriList(redirectUris, applicationType, uriContext);
    }
  }

  let nextLogoutUris = safeParseStringArray(existing.postLogoutRedirectUris);
  if (postLogoutRedirectUris !== undefined) {
    nextLogoutUris =
      applicationType === "service"
        ? []
        : validateUriList(postLogoutRedirectUris, applicationType, uriContext);
  }

  let nextM2mScopes = safeParseStringArray(existing.clientCredentialsScopes);
  let nextScopes = scopes ?? safeParseStringArray(existing.scopes);
  if (clientCredentialsScopes !== undefined) {
    if (applicationType !== "service") {
      throw new AdminError(400, "clientCredentialsScopes can only be set on service clients.");
    }
    nextM2mScopes = validateM2mScopes(clientCredentialsScopes);
    nextScopes = nextM2mScopes;
  }

  const nextName = name ?? (existing.name?.trim() || existing.clientId);
  const nextDisabled = disabled !== undefined ? (disabled ? 1 : 0) : existing.disabled ? 1 : 0;
  const nextSkipConsent =
    skipConsent !== undefined ? (skipConsent ? 1 : 0) : existing.skipConsent ? 1 : 0;
  const currentStaffOnly = await isClientStaffOnly(db, clientId);
  const nextStaffOnly = applicationType === "service" ? false : (staffOnly ?? currentStaffOnly);
  const currentTestSignIn = await readClientTestSignIn(db, clientId);
  const nextTestSignIn = applicationType === "service" ? false : (testSignIn ?? currentTestSignIn);
  if (testSignIn && applicationType === "service") {
    throw new AdminError(400, "Test sign-in is for apps people sign in to, not service clients.");
  }
  const now = Date.now();
  const fieldValues = [
    nextDisabled,
    nextSkipConsent,
    JSON.stringify(nextRedirectUris),
    JSON.stringify(nextLogoutUris),
    JSON.stringify(nextScopes),
    JSON.stringify(nextM2mScopes),
    now,
    clientId,
  ];

  const storedScopes = safeParseStringArray(existing.scopes);
  const ended = await endTokensOnScopeChange(db, clientId, storedScopes, nextScopes);
  const scopeNote = scopeChangeNote(storedScopes, nextScopes, ended);

  let newSecret: string | null = null;
  if (rotate) {
    newSecret = randomToken(32);
    const secretHash = await hashClientSecret(newSecret);
    await db
      .prepare(
        `UPDATE oauthClient
         SET name = ?, clientSecret = ?, disabled = ?, skipConsent = ?,
             redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?,
             clientCredentialsScopes = ?, updatedAt = ?
         WHERE clientId = ?`,
      )
      .bind(nextName, secretHash, ...fieldValues)
      .run();
    await logAudit(db, {
      action: AUDIT_ACTIONS.clientSecretRotated,
      actorEmail,
      target: clientId,
      detail: `Rotated secret for ${nextName}${scopeNote}`,
      meta,
    });
  } else {
    await db
      .prepare(
        `UPDATE oauthClient
         SET name = ?, disabled = ?, skipConsent = ?,
             redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?,
             clientCredentialsScopes = ?, updatedAt = ?
         WHERE clientId = ?`,
      )
      .bind(nextName, ...fieldValues)
      .run();
    if (staffOnly !== undefined && applicationType !== "service") {
      await setClientStaffOnly(db, clientId, nextStaffOnly);
    }
    if (testSignIn !== undefined && applicationType !== "service") {
      await setClientTestSignIn(db, clientId, nextTestSignIn);
    }
    const policyNotes = [
      staffOnly !== undefined ? `set to ${nextStaffOnly ? "staff only" : "open to all"}` : null,
      testSignIn !== undefined ? `test sign-in ${nextTestSignIn ? "on" : "off"}` : null,
    ].filter((note) => note !== null);
    await logAudit(db, {
      action:
        disabled !== undefined
          ? nextDisabled
            ? AUDIT_ACTIONS.clientDisabled
            : AUDIT_ACTIONS.clientEnabled
          : policyNotes.length > 0
            ? AUDIT_ACTIONS.clientPolicyUpdated
            : AUDIT_ACTIONS.clientUpdated,
      actorEmail,
      target: clientId,
      detail:
        (policyNotes.length > 0 ? `${nextName} ${policyNotes.join(", ")}` : `${nextName}`) +
        scopeNote,
      meta,
    });
  }

  return {
    client: serializeClient(
      {
        clientId,
        name: nextName,
        disabled: nextDisabled,
        skipConsent: nextSkipConsent,
        applicationType: existing.applicationType,
        grantTypes: existing.grantTypes,
        redirectUris: JSON.stringify(nextRedirectUris),
        postLogoutRedirectUris: JSON.stringify(nextLogoutUris),
        scopes: JSON.stringify(nextScopes),
        clientCredentialsScopes: JSON.stringify(nextM2mScopes),
        createdAt: existing.createdAt,
        updatedAt: now,
      },
      nextStaffOnly,
      nextTestSignIn,
    ),
    clientSecret: newSecret,
  };
}

/**
 * Every table with rows that belong to one OAuth client (src/db/migrations), child rows first and
 * the oauthClient row last, so a failure part-way leaves the client in place to delete again.
 * Access tokens go before refresh tokens: deleting a refresh token cascades to its access tokens
 * and would hide them from the count.
 */
const CLIENT_ROW_TABLES = [
  "oauthAccessToken",
  "oauthRefreshToken",
  "oauthConsent",
  "oauthClientResource",
  "client_policy",
  "oauthClient",
] as const;

/** What `deleteClient` removed besides the client itself. */
export interface DeletedClientRows {
  accessTokens: number;
  refreshTokens: number;
  consents: number;
}

/**
 * Deletes one OAuth client and everything hanging off it (access and refresh tokens, consents,
 * resource links, staff-only policy), so everyone signed in to that app through Remy ID is signed
 * out of it, then audits `client.deleted` with `detail`. No safeguards: callers decide whether the
 * client may go (`deleteDisabledClient` for clients.delete, `deleteMcpClient` for setup.remove).
 * Returns null when there was no such client.
 */
export async function deleteClient(
  db: D1DatabaseLike,
  clientId: string,
  actorEmail: string | null,
  meta: RequestMeta,
  detail: string | ((rows: DeletedClientRows) => string),
): Promise<DeletedClientRows | null> {
  const existing = await db
    .prepare("SELECT clientId FROM oauthClient WHERE clientId = ?")
    .bind(clientId)
    .first<{ clientId: string }>();
  if (!existing) {
    return null;
  }
  const removed = new Map<string, number>();
  for (const table of CLIENT_ROW_TABLES) {
    // Table names are the constants above, never input.
    const res = await db
      .prepare(`DELETE FROM ${table} WHERE clientId = ? RETURNING clientId`)
      .bind(clientId)
      .all<{ clientId: string }>();
    removed.set(table, res.results?.length ?? 0);
  }
  const rows: DeletedClientRows = {
    accessTokens: removed.get("oauthAccessToken") ?? 0,
    refreshTokens: removed.get("oauthRefreshToken") ?? 0,
    consents: removed.get("oauthConsent") ?? 0,
  };
  await logAudit(db, {
    action: AUDIT_ACTIONS.clientDeleted,
    actorEmail,
    target: clientId,
    detail: typeof detail === "function" ? detail(rows) : detail,
    meta,
  });
  return rows;
}

function countOf(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * `clients.delete` (Web, CLI, MCP `clients_delete`): deletes a client an admin has already
 * disabled (plans/alignment.md D12). Disable is the reversible off switch; Delete is the cleanup.
 * Refuses an active client and the MCP connector's client (setup owns that one) with the shared
 * `clientDeleteBlocker` message, and 404s for an unknown id.
 */
export async function deleteDisabledClient(
  db: D1DatabaseLike,
  clientId: string,
  actorEmail: string | null,
  meta: RequestMeta,
): Promise<DeleteClientResult> {
  const protectedReason = clientDeleteBlocker({ clientId, disabled: true });
  if (protectedReason) {
    throw new AdminError(400, protectedReason);
  }
  const row = await db
    .prepare(`SELECT ${CLIENT_COLUMNS} FROM oauthClient WHERE clientId = ?`)
    .bind(clientId)
    .first<OAuthClientRow>();
  if (!row) {
    throw new AdminError(404, `Client not found: ${clientId}`);
  }
  const blocker = clientDeleteBlocker({ clientId, disabled: Boolean(row.disabled) });
  if (blocker) {
    throw new AdminError(400, blocker);
  }
  const name = row.name?.trim() || clientId;
  const type = normalizeClientType(row.applicationType, safeParseStringArray(row.grantTypes));
  const removed = await deleteClient(
    db,
    clientId,
    actorEmail,
    meta,
    (rows) =>
      `Deleted ${type} client ${name}: ${countOf(rows.accessTokens, "access token")}, ${countOf(rows.refreshTokens, "refresh token")} and ${countOf(rows.consents, "consent")} removed`,
  );
  if (!removed) {
    throw new AdminError(404, `Client not found: ${clientId}`);
  }
  return { ok: true, clientId, name, ...removed };
}
