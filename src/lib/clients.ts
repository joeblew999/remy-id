// OAuth client registry logic shared by REST (src/routes/api/clients.ts) and oRPC
// (src/app/routers/clients.ts): list, register/upsert, update/rotate, delete. Moved verbatim from the REST
// route so every surface gets identical validation, audit events and responses.
// Supports web (confidential), native (public PKCE, RFC 8252 reverse-DNS redirects), and
// service (narrow client_credentials M2M) clients, plus per-client staffOnly gating.
//
// On Void's `db` (plans/typed-data.md) over Better Auth's tables (@auth-schema). Clients are read
// from the D1 primary first (src/lib/primary-db.ts): Better Auth writes them too (dynamic
// registration) on its own session, and a stale `disabled` or secret read before a write would undo
// a change made a moment ago (re-enable a client just disabled, delete one just enabled again).
// Writes go through `db`, so they move the request's bookmark. The JSON columns come back decoded
// once: an array for rows Remy ID wrote, a JSON string for rows Better Auth wrote (it encodes its
// arrays itself before the column encodes them again); safeParseStringArray reads both.
import {
  oauthAccessTokenTable,
  oauthClientResourceTable,
  oauthClientTable,
  oauthConsentTable,
  oauthRefreshTokenTable,
} from "@auth-schema";
import { clientPolicy } from "@schema";
import { and, db, eq } from "void/db";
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
import type { AppClientType, RedirectContext } from "./admin";
import {
  AUDIT_ACTIONS,
  CLIENT_ACCESS_LABEL,
  CLIENT_TYPE_LABEL,
  clientDeleteBlocker,
} from "./admin-catalog";
import { recordAudit } from "./audit";
import type { AuditNote, RequestMeta } from "./audit";
import { TOKEN_EXCHANGE_GRANT } from "./grant-types";
import {
  forgetClientPolicy,
  getClientPolicyMap,
  getFirstPartyClients,
  getTestSignInClients,
  isClientStaffOnly,
  readClientFirstParty,
  readClientTestSignIn,
  setClientFirstParty,
  setClientStaffOnly,
  setClientTestSignIn,
} from "./policy";
import { cappedCount, keyset, pageLimit } from "./keyset";
import { primaryDb } from "./primary-db";
import { registrationRule, revokeClientCredentials } from "./registration-credentials";
import type { RegistrationGrant } from "./registration-credentials";

/** The columns a client is shown and re-synced from (never its secret). */
const CLIENT_COLUMNS = {
  clientId: oauthClientTable.clientId,
  name: oauthClientTable.name,
  disabled: oauthClientTable.disabled,
  skipConsent: oauthClientTable.skipConsent,
  applicationType: oauthClientTable.applicationType,
  grantTypes: oauthClientTable.grantTypes,
  redirectUris: oauthClientTable.redirectUris,
  postLogoutRedirectUris: oauthClientTable.postLogoutRedirectUris,
  scopes: oauthClientTable.scopes,
  clientCredentialsScopes: oauthClientTable.clientCredentialsScopes,
  createdAt: oauthClientTable.createdAt,
  updatedAt: oauthClientTable.updatedAt,
};

type OAuthClientRow = Pick<typeof oauthClientTable.$inferSelect, keyof typeof CLIENT_COLUMNS>;

/** One client's row, read from the primary; undefined when there is none. */
function findClientRow(clientId: string): Promise<OAuthClientRow | undefined> {
  return primaryDb()
    .select(CLIENT_COLUMNS)
    .from(oauthClientTable)
    .where(eq(oauthClientTable.clientId, clientId))
    .get();
}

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

export { TOKEN_EXCHANGE_GRANT };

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
  firstParty: boolean,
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
    firstParty: applicationType === "service" ? false : firstParty,
    redirectUris,
    postLogoutRedirectUris,
    scopes,
    clientCredentialsScopes,
    grantTypes,
    // Only a web client has a site to open; a native app's redirects are its own scheme or loopback.
    launchUrl:
      applicationType === "web" ? deriveLaunchUrl(postLogoutRedirectUris, redirectUris) : null,
    createdAt: row.createdAt?.getTime() || null,
    updatedAt: row.updatedAt?.getTime() || null,
  };
}

/** Client id order (index oauthClient_clientId_unique): a client's place never moves. */
const CLIENT_ORDER = keyset<{ clientId: string }>("clients", [
  { key: oauthClientTable.clientId, order: "asc", kind: "string", of: (client) => client.clientId },
]);

export interface ListClientsOptions {
  cursor?: string | null;
  limit?: number | null;
  /** Just this client (an empty page when there is none). */
  clientId?: string | null;
}

/**
 * One page of registered clients in client id order (src/contract/paging.ts), each with its
 * staff-only policy, plus how many are registered and disabled (capped at COUNT_CAP). Rows come
 * from the primary (see the top of this file). A bad cursor throws AdminError 400.
 */
export async function listClients(opts: ListClientsOptions = {}): Promise<{
  items: Array<OAuthClient>;
  nextCursor: string | null;
  summary: { registered: number; disabled: number };
}> {
  const limit = pageLimit(opts.limit);
  const only = opts.clientId ? eq(oauthClientTable.clientId, opts.clientId) : undefined;
  const after = CLIENT_ORDER.after(opts.cursor);
  const [rows, [[registered], [disabled]], policyMap, testSignIn, firstParty] = await Promise.all([
    primaryDb()
      .select(CLIENT_COLUMNS)
      .from(oauthClientTable)
      .where(and(only, after))
      .orderBy(...CLIENT_ORDER.orderBy)
      .limit(limit + 1),
    db.batch([
      cappedCount(oauthClientTable),
      cappedCount(oauthClientTable, eq(oauthClientTable.disabled, true)),
    ]),
    getClientPolicyMap(),
    getTestSignInClients(),
    getFirstPartyClients(),
  ]);
  const page = CLIENT_ORDER.page(rows, limit);
  return {
    items: page.items.map((row) =>
      serializeClient(
        row,
        policyMap.get(row.clientId) ?? false,
        testSignIn.has(row.clientId),
        firstParty.has(row.clientId),
      ),
    ),
    nextCursor: page.nextCursor,
    summary: { registered: Number(registered?.n ?? 0), disabled: Number(disabled?.n ?? 0) },
  };
}

/** One client as clients.list shows it, or null when there is none. */
export async function findClient(clientId: string): Promise<OAuthClient | null> {
  return (await listClients({ clientId })).items[0] ?? null;
}

interface ClientShape {
  redirectUris: Array<string>;
  postLogoutRedirectUris: Array<string>;
  scopes: Array<string>;
  clientCredentialsScopes: Array<string>;
  grantTypes: Array<string>;
  responseTypes: Array<string>;
  requirePKCE: boolean;
  tokenEndpointAuthMethod: string;
  dbApplicationType: string;
}

/** An existing client as `registerClient` needs it to keep what the caller did not send. */
interface StoredClient {
  row: OAuthClientRow;
  applicationType: AppClientType;
  staffOnly: boolean;
  testSignIn: boolean;
  firstParty: boolean;
}

async function findStoredClient(clientId: string): Promise<StoredClient | null> {
  const row = await findClientRow(clientId);
  if (!row) {
    return null;
  }
  return {
    row,
    applicationType: normalizeClientType(row.applicationType, safeParseStringArray(row.grantTypes)),
    staffOnly: await isClientStaffOnly(clientId),
    testSignIn: await readClientTestSignIn(clientId),
    firstParty: await readClientFirstParty(clientId),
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
      requirePKCE: false,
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
    requirePKCE: true,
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
  clientId: string,
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): Promise<number> {
  if (sameScopes(before, after)) {
    return 0;
  }
  // Access tokens first: deleting a refresh token cascades to its access tokens (uncounted).
  const [access, refresh] = await db.batch([
    db
      .delete(oauthAccessTokenTable)
      .where(eq(oauthAccessTokenTable.clientId, clientId))
      .returning({ id: oauthAccessTokenTable.id }),
    db
      .delete(oauthRefreshTokenTable)
      .where(eq(oauthRefreshTokenTable.clientId, clientId))
      .returning({ id: oauthRefreshTokenTable.id }),
  ]);
  return access.length + refresh.length;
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
 *
 * `grant`: the caller is a registration credential (src/lib/registration-credentials.ts), so the
 * client id defaults to its own and registrationRule keeps it to that client and away from staff's
 * settings, before anything is written.
 */
export async function registerClient(
  input: RegisterClientInput,
  actorEmail: string | null,
  meta: RequestMeta,
  redirects: RedirectContext = PRODUCTION_REDIRECTS,
  note?: AuditNote,
  grant?: RegistrationGrant,
): Promise<RegisterClientResult> {
  const { name, rotate } = input;
  const wantedId = input.clientId ?? grant?.clientId;
  // A new random id cannot exist yet: validate before touching the database.
  const stored = wantedId ? await findStoredClient(wantedId) : null;
  const clientId = wantedId ?? randomToken(24);
  const applicationType = resolveApplicationType(input, stored, clientId);
  if (grant) {
    registrationRule({
      grant,
      clientId,
      applicationType,
      scopes: input.scopes,
      storedScopes: stored ? safeParseStringArray(stored.row.scopes) : null,
      sent: {
        skipConsent: input.skipConsent,
        staffOnly: input.staffOnly,
        testSignIn: input.testSignIn,
        firstParty: input.firstParty,
      },
      current: {
        skipConsent: stored ? Boolean(stored.row.skipConsent) : defaultSkipConsent(applicationType),
        staffOnly: stored?.staffOnly ?? REGISTER_CLIENT_DEFAULTS.staffOnly,
        testSignIn: stored?.testSignIn ?? REGISTER_CLIENT_DEFAULTS.testSignIn,
        firstParty: stored?.firstParty ?? REGISTER_CLIENT_DEFAULTS.firstParty,
      },
    });
  }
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
  // First party (the `staff` claim) only where staff say so: off on create, kept on re-sync.
  const firstParty =
    applicationType === "service"
      ? false
      : (input.firstParty ?? stored?.firstParty ?? REGISTER_CLIENT_DEFAULTS.firstParty);
  const accessNote =
    (staffOnly ? ` (${CLIENT_ACCESS_LABEL.staff.toLowerCase()})` : "") +
    (testSignIn && input.testSignIn !== undefined ? "; test sign-in on" : "") +
    (!testSignIn && stored?.testSignIn ? "; test sign-in off" : "") +
    (firstParty !== Boolean(stored?.firstParty) && (stored || firstParty)
      ? `; first party ${firstParty ? "on" : "off"}`
      : "");
  const now = Date.now();

  const isPublicClient = applicationType === "native";
  const sharedValues = {
    name,
    redirectUris: shape.redirectUris,
    postLogoutRedirectUris: shape.postLogoutRedirectUris,
    scopes: shape.scopes,
    clientCredentialsScopes: shape.clientCredentialsScopes,
    skipConsent,
    applicationType: shape.dbApplicationType,
    grantTypes: shape.grantTypes,
    responseTypes: shape.responseTypes,
    requirePKCE: shape.requirePKCE,
    tokenEndpointAuthMethod: shape.tokenEndpointAuthMethod,
    updatedAt: new Date(now),
  };

  if (stored && rotate && isPublicClient) {
    throw new AdminError(400, "Native public PKCE clients do not use a client secret.");
  }

  if (stored) {
    let clientSecret: string | null = null;
    if (rotate) {
      clientSecret = randomToken(32);
      await db
        .update(oauthClientTable)
        .set({ ...sharedValues, clientSecret: await hashClientSecret(clientSecret) })
        .where(eq(oauthClientTable.clientId, clientId));
    } else {
      await db
        .update(oauthClientTable)
        .set(sharedValues)
        .where(eq(oauthClientTable.clientId, clientId));
    }
    // Only an explicit staffOnly / testSignIn changes the policy; otherwise the stored one stays.
    if (input.staffOnly !== undefined && applicationType !== "service") {
      await setClientStaffOnly(clientId, staffOnly);
    }
    if (input.testSignIn !== undefined && applicationType !== "service") {
      await setClientTestSignIn(clientId, testSignIn);
    }
    if (input.firstParty !== undefined && applicationType !== "service") {
      await setClientFirstParty(clientId, firstParty);
    }
    const storedScopes = safeParseStringArray(stored.row.scopes);
    const ended = await endTokensOnScopeChange(clientId, storedScopes, shape.scopes);
    const scopeNote = scopeChangeNote(storedScopes, shape.scopes, ended);
    await recordAudit(note, {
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

  await db.insert(oauthClientTable).values({
    ...sharedValues,
    id: crypto.randomUUID(),
    clientId,
    clientSecret: secretHash,
    disabled: false,
    enableEndSession: true,
    createdAt: new Date(now),
    dpopBoundAccessTokens: false,
  });

  if (staffOnly) {
    await setClientStaffOnly(clientId, true);
  }
  if (testSignIn) {
    await setClientTestSignIn(clientId, true);
  }
  if (firstParty) {
    await setClientFirstParty(clientId, true);
  }

  await recordAudit(note, {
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
  input: UpdateClientInput,
  actorEmail: string | null,
  meta: RequestMeta,
  redirects: RedirectContext = PRODUCTION_REDIRECTS,
  note?: AuditNote,
): Promise<UpdateClientResult> {
  const {
    clientId,
    name,
    disabled,
    skipConsent,
    staffOnly,
    testSignIn,
    firstParty,
    redirectUris,
    postLogoutRedirectUris,
    scopes,
    clientCredentialsScopes,
    rotate,
  } = input;
  const existing = await findClientRow(clientId);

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
  const nextDisabled = disabled ?? Boolean(existing.disabled);
  const nextSkipConsent = skipConsent ?? Boolean(existing.skipConsent);
  const currentStaffOnly = await isClientStaffOnly(clientId);
  const nextStaffOnly = applicationType === "service" ? false : (staffOnly ?? currentStaffOnly);
  const currentTestSignIn = await readClientTestSignIn(clientId);
  const nextTestSignIn = applicationType === "service" ? false : (testSignIn ?? currentTestSignIn);
  if (testSignIn && applicationType === "service") {
    throw new AdminError(400, "Test sign-in is for apps people sign in to, not service clients.");
  }
  const currentFirstParty = await readClientFirstParty(clientId);
  const nextFirstParty = applicationType === "service" ? false : (firstParty ?? currentFirstParty);
  if (firstParty && applicationType === "service") {
    throw new AdminError(
      400,
      "First party is for apps people sign in to: a service client never receives the staff claim.",
    );
  }
  const now = Date.now();
  const fieldValues = {
    name: nextName,
    disabled: nextDisabled,
    skipConsent: nextSkipConsent,
    redirectUris: nextRedirectUris,
    postLogoutRedirectUris: nextLogoutUris,
    scopes: nextScopes,
    clientCredentialsScopes: nextM2mScopes,
    updatedAt: new Date(now),
  };

  const storedScopes = safeParseStringArray(existing.scopes);
  const ended = await endTokensOnScopeChange(clientId, storedScopes, nextScopes);
  const scopeNote = scopeChangeNote(storedScopes, nextScopes, ended);

  let newSecret: string | null = null;
  if (rotate) {
    newSecret = randomToken(32);
    const secretHash = await hashClientSecret(newSecret);
    await db
      .update(oauthClientTable)
      .set({ ...fieldValues, clientSecret: secretHash })
      .where(eq(oauthClientTable.clientId, clientId));
  } else {
    await db
      .update(oauthClientTable)
      .set(fieldValues)
      .where(eq(oauthClientTable.clientId, clientId));
  }

  if (staffOnly !== undefined && applicationType !== "service") {
    await setClientStaffOnly(clientId, nextStaffOnly);
  }
  if (testSignIn !== undefined && applicationType !== "service") {
    await setClientTestSignIn(clientId, nextTestSignIn);
  }
  if (firstParty !== undefined && applicationType !== "service") {
    await setClientFirstParty(clientId, nextFirstParty);
  }

  const policyNotes = [
    staffOnly !== undefined ? `set to ${nextStaffOnly ? "staff only" : "open to all"}` : null,
    testSignIn !== undefined ? `test sign-in ${nextTestSignIn ? "on" : "off"}` : null,
    firstParty !== undefined ? `first party ${nextFirstParty ? "on" : "off"}` : null,
  ].filter((entry) => entry !== null);

  if (rotate) {
    await recordAudit(note, {
      action: AUDIT_ACTIONS.clientSecretRotated,
      actorEmail,
      target: clientId,
      detail: `Rotated secret for ${nextName}${policyNotes.length > 0 ? ` (${policyNotes.join(", ")})` : ""}${scopeNote}`,
      meta,
    });
  } else {
    await recordAudit(note, {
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
        ...fieldValues,
        clientId,
        applicationType: existing.applicationType,
        grantTypes: existing.grantTypes,
        createdAt: existing.createdAt,
      },
      nextStaffOnly,
      nextTestSignIn,
      nextFirstParty,
    ),
    clientSecret: newSecret,
  };
}

/** What `deleteClient` removed besides the client itself. */
export interface DeletedClientRows {
  accessTokens: number;
  refreshTokens: number;
  consents: number;
}

/**
 * Deletes one OAuth client and everything hanging off it (access and refresh tokens, consents,
 * resource links, staff-only policy), so everyone signed in to that app through Remy ID is signed
 * out of it, and revokes its registration credentials (they could register it again), then audits
 * `client.deleted` with `detail`. No safeguards: callers decide whether the
 * client may go (`deleteDisabledClient` for clients.delete, `deleteMcpClient` for setup.remove).
 * Returns null when there was no such client.
 */
export async function deleteClient(
  clientId: string,
  actorEmail: string | null,
  meta: RequestMeta,
  detail: string | ((rows: DeletedClientRows) => string),
  note?: AuditNote,
): Promise<DeletedClientRows | null> {
  const existing = await primaryDb()
    .select({ clientId: oauthClientTable.clientId })
    .from(oauthClientTable)
    .where(eq(oauthClientTable.clientId, clientId))
    .get();
  if (!existing) {
    return null;
  }
  // Every table with rows that belong to the client (src/db/migrations), in one batch: all of it
  // goes, or none. Access tokens go before refresh tokens: deleting a refresh token cascades to its
  // access tokens and would hide them from the count. The oauthClient row goes last.
  const [accessTokens, refreshTokens, consents] = await db.batch([
    db
      .delete(oauthAccessTokenTable)
      .where(eq(oauthAccessTokenTable.clientId, clientId))
      .returning({ id: oauthAccessTokenTable.id }),
    db
      .delete(oauthRefreshTokenTable)
      .where(eq(oauthRefreshTokenTable.clientId, clientId))
      .returning({ id: oauthRefreshTokenTable.id }),
    db
      .delete(oauthConsentTable)
      .where(eq(oauthConsentTable.clientId, clientId))
      .returning({ id: oauthConsentTable.id }),
    db.delete(oauthClientResourceTable).where(eq(oauthClientResourceTable.clientId, clientId)),
    db.delete(clientPolicy).where(eq(clientPolicy.clientId, clientId)),
    revokeClientCredentials(clientId, actorEmail, Date.now()),
    db.delete(oauthClientTable).where(eq(oauthClientTable.clientId, clientId)),
  ]);
  forgetClientPolicy(clientId);
  const rows: DeletedClientRows = {
    accessTokens: accessTokens.length,
    refreshTokens: refreshTokens.length,
    consents: consents.length,
  };
  await recordAudit(note, {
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
  clientId: string,
  actorEmail: string | null,
  meta: RequestMeta,
  note?: AuditNote,
): Promise<DeleteClientResult> {
  const protectedReason = clientDeleteBlocker({ clientId, disabled: true });
  if (protectedReason) {
    throw new AdminError(400, protectedReason);
  }
  const row = await findClientRow(clientId);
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
    clientId,
    actorEmail,
    meta,
    (rows) =>
      `Deleted ${type} client ${name}: ${countOf(rows.accessTokens, "access token")}, ${countOf(rows.refreshTokens, "refresh token")} and ${countOf(rows.consents, "consent")} removed`,
    note,
  );
  if (!removed) {
    throw new AdminError(404, `Client not found: ${clientId}`);
  }
  return { ok: true, clientId, name, ...removed };
}
