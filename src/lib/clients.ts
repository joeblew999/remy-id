// OAuth client registry logic shared by REST (src/routes/api/clients.ts) and oRPC
// (src/app/routers/clients.ts): list, register/upsert, update/rotate. Moved verbatim from the REST
// route so every surface gets identical validation, audit events and responses.
// Supports web (confidential), native (public PKCE, RFC 8252 reverse-DNS redirects), and
// service (narrow client_credentials M2M) clients, plus per-client staffOnly gating.
import { REGISTER_CLIENT_DEFAULTS } from "../contract/admin";
import type {
  OAuthClient,
  RegisterClientInput,
  RegisterClientResult,
  UpdateClientInput,
  UpdateClientResult,
} from "../contract/admin";
import {
  AdminError,
  deriveLaunchUrl,
  safeParseStringArray,
  validateClientCredentialsScopes,
  validateRedirectUri,
} from "./admin";
import type { AppClientType, D1DatabaseLike } from "./admin";
import { AUDIT_ACTIONS, CLIENT_ACCESS_LABEL, CLIENT_TYPE_LABEL } from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import { getClientPolicyMap, isClientStaffOnly, setClientStaffOnly } from "./policy";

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
function validateUriList(uris: Array<string>, applicationType: AppClientType): Array<string> {
  const validated: Array<string> = [];
  for (const raw of uris) {
    const check = validateRedirectUri(raw, applicationType);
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

function serializeClient(row: OAuthClientRow, staffOnly: boolean): OAuthClient {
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
    redirectUris,
    postLogoutRedirectUris,
    scopes,
    clientCredentialsScopes,
    grantTypes,
    launchUrl:
      applicationType === "service" ? null : deriveLaunchUrl(postLogoutRedirectUris, redirectUris),
    createdAt: row.createdAt ? Number(row.createdAt) : null,
    updatedAt: row.updatedAt ? Number(row.updatedAt) : null,
  };
}

/** Every registered client, name order, with its staff-only policy. */
export async function listClients(db: D1DatabaseLike): Promise<{ clients: Array<OAuthClient> }> {
  const [res, policyMap] = await Promise.all([
    db
      .prepare(
        `SELECT ${CLIENT_COLUMNS}
         FROM oauthClient
         ORDER BY name ASC, createdAt DESC`,
      )
      .all<OAuthClientRow>(),
    getClientPolicyMap(db),
  ]);
  return {
    clients: (res.results ?? []).map((row) =>
      serializeClient(row, policyMap.get(row.clientId) ?? false),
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
  const redirectUris = validateUriList(input.redirectUris, applicationType);
  const postLogoutRedirectUris =
    input.postLogoutRedirectUris && input.postLogoutRedirectUris.length > 0
      ? validateUriList(input.postLogoutRedirectUris, applicationType)
      : defaultPostLogoutUris(redirectUris);
  const storedScopes = stored ? safeParseStringArray(stored.row.scopes) : [];
  return {
    redirectUris,
    postLogoutRedirectUris,
    scopes: pickList(input.scopes, storedScopes, REGISTER_CLIENT_DEFAULTS.scopes),
    clientCredentialsScopes: [],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    requirePKCE: 1,
    tokenEndpointAuthMethod: applicationType === "native" ? "none" : "client_secret_basic",
    dbApplicationType: applicationType,
  };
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

/**
 * POST /api/clients and `clients.register`: create a client, or — when `clientId` already exists —
 * re-sync its metadata (`outcome: "updated"`) or rotate its secret (`rotate: true`).
 * Re-sync and rotate KEEP the stored type, scopes, skipConsent and staff-only policy unless the
 * caller sends them explicitly; only a create applies REGISTER_CLIENT_DEFAULTS (plans/alignment.md D2).
 */
export async function registerClient(
  db: D1DatabaseLike,
  input: RegisterClientInput,
  actorEmail: string | null,
  meta: RequestMeta,
): Promise<RegisterClientResult> {
  const { name, rotate } = input;
  // A new random id cannot exist yet: validate before touching the database.
  const stored = input.clientId ? await findStoredClient(db, input.clientId) : null;
  const clientId = input.clientId ?? randomToken(24);
  const applicationType = resolveApplicationType(input, stored, clientId);
  const shape = resolveClientShape(input, applicationType, stored);
  const skipConsent =
    input.skipConsent ??
    (stored ? Boolean(stored.row.skipConsent) : REGISTER_CLIENT_DEFAULTS.skipConsent);
  const staffOnly =
    applicationType === "service"
      ? false
      : (input.staffOnly ?? stored?.staffOnly ?? REGISTER_CLIENT_DEFAULTS.staffOnly);
  const accessNote = staffOnly ? ` (${CLIENT_ACCESS_LABEL.staff.toLowerCase()})` : "";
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
    // Only an explicit staffOnly changes the policy; otherwise the stored one stays as it is.
    if (input.staffOnly !== undefined && applicationType !== "service") {
      await setClientStaffOnly(db, clientId, staffOnly);
    }
    await logAudit(db, {
      action: rotate ? AUDIT_ACTIONS.clientSecretRotated : AUDIT_ACTIONS.clientUpdated,
      actorEmail,
      target: clientId,
      detail: rotate
        ? `Rotated secret for ${name}${accessNote}`
        : `Synced ${applicationType} metadata for ${name}${accessNote}`,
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
): Promise<UpdateClientResult> {
  const {
    clientId,
    name,
    disabled,
    skipConsent,
    staffOnly,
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

  let nextRedirectUris = safeParseStringArray(existing.redirectUris);
  if (redirectUris !== undefined) {
    if (applicationType === "service") {
      nextRedirectUris = [];
    } else {
      if (redirectUris.length === 0) {
        throw new AdminError(400, "At least one redirect URI is required.");
      }
      nextRedirectUris = validateUriList(redirectUris, applicationType);
    }
  }

  let nextLogoutUris = safeParseStringArray(existing.postLogoutRedirectUris);
  if (postLogoutRedirectUris !== undefined) {
    nextLogoutUris =
      applicationType === "service" ? [] : validateUriList(postLogoutRedirectUris, applicationType);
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
      detail: `Rotated secret for ${nextName}`,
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
    await logAudit(db, {
      action:
        disabled !== undefined
          ? nextDisabled
            ? AUDIT_ACTIONS.clientDisabled
            : AUDIT_ACTIONS.clientEnabled
          : staffOnly !== undefined
            ? AUDIT_ACTIONS.clientPolicyUpdated
            : AUDIT_ACTIONS.clientUpdated,
      actorEmail,
      target: clientId,
      detail:
        staffOnly !== undefined
          ? `${nextName} set to ${nextStaffOnly ? "staff only" : "open to all"}`
          : `${nextName}`,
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
    ),
    clientSecret: newSecret,
  };
}
