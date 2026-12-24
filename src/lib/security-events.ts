// Notices to apps about an identity (plans/identity-lifecycle.md): Security Event Tokens (RFC 8417)
// with OpenID RISC event types, signed with Remy ID's own JWKS key (the one that signs id_tokens, so
// apps verify them with the same /api/auth/jwks), pushed to each app's events URL (RFC 8935), and
// retried with backoff for DELIVERY_RETRY_HOURS by src/crons/security-events.ts.
//
// Who is told: only the apps the person actually used (a consent, a token, or a code or refresh
// token redeemed for them, recorded in user_client_link), never every registered app.
//
// Lifecycle of one notice: prepareNotices signs one SET per app (no writes, so a signing failure
// changes nothing), the caller applies the change (disable, enable, delete), queueNotices stores the
// SETs as `pending` (closing older pending notices about the same person for the same app as
// `superseded`), and deliverSecurityEvents sends them: right away in waitUntil, then from the cron.
//
// Queries run on Void's `db` (plans/typed-data.md); the tables are in @schema and its migrations.
import {
  oauthAccessTokenTable,
  oauthClientTable,
  oauthConsentTable,
  oauthRefreshTokenTable,
} from "@auth-schema";
import { clientEventReceiver, securityEventDelivery, userClientLink } from "@schema";
import type { GenericEndpointContext } from "better-auth";
import { resolveSigningKey } from "better-auth/plugins";
import type { JwtOptions } from "better-auth/plugins";
import { and, asc, count, db, desc, eq, inArray, lt, lte, or, sql } from "void/db";
import type { AnyColumn, SQL } from "void/db";
import { AdminError } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import { toBase64Url } from "./clients";
import { primaryDb } from "./primary-db";
import {
  DELIVERY_RETRY_HOURS,
  SECURITY_EVENT_LABEL,
  SECURITY_EVENT_PHRASE,
  SET_JWT_TYP,
  SET_MEDIA_TYPE,
  SUPERSEDES,
  securityEventUri,
} from "./security-event-types";
import type { DeliveryStatus, SecurityEventType } from "./security-event-types";

/** Audit action written when Remy ID gives up on a notice (contains "failed": a failure). */
export const DELIVERY_FAILED_ACTION = AUDIT_ACTIONS.noticeDeliveryFailed;

export const DELIVERY_RETRY_WINDOW_MS = DELIVERY_RETRY_HOURS * 60 * 60 * 1000;
/** Wait after the nth failed attempt (the last value repeats until the retry window closes). */
export const RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  3 * 60 * 60_000,
  6 * 60 * 60_000,
] as const;
/** A claimed delivery is invisible to other senders this long (a crashed sender's claim expires). */
export const DELIVERY_LEASE_MS = 2 * 60_000;
/** Per-attempt time limit for an app's events URL. */
export const DELIVERY_TIMEOUT_MS = 10_000;
/** Delivered and superseded notices are kept this long, failed ones as long as the audit log. */
export const DELIVERED_RETENTION_DAYS = 30;
export const FAILED_RETENTION_DAYS = 90;
/** Most notices one cron run (or one waitUntil) sends. */
export const DELIVERY_BATCH = 50;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `expression IN (values)` with the values bound as ONE JSON array: D1 allows 100 bound values per
 * query, and a page of users (250) or a batch of notices can pass that. Shared with
 * src/lib/identity-lifecycle.ts.
 */
export function inJsonList(expression: AnyColumn | SQL, values: ReadonlyArray<string>): SQL {
  return sql`${expression} in (select value from json_each(${JSON.stringify(values)}))`;
}

/**
 * SQLite's implicit rowid of a notice (not a column of the schema): the insertion order that breaks
 * ties between notices queued in the same millisecond.
 */
const deliveryRowid: SQL = sql`${securityEventDelivery}.rowid`;

// ---------------------------------------------------------------------------------------------
// Events URL per app (clients.register / clients.update)
// ---------------------------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** An app's events URL: https://, or http:// on localhost for development; no fragment. */
export function validateEventsUri(
  raw: string,
): { ok: true; uri: string } | { ok: false; reason: string } {
  const uri = raw.trim();
  if (!uri) {
    return { ok: false, reason: "Events URL cannot be empty." };
  }
  if (!URL.canParse(uri)) {
    return { ok: false, reason: `Invalid events URL: ${uri}` };
  }
  const parsed = new URL(uri);
  if (parsed.hash || uri.includes("#")) {
    return { ok: false, reason: `Events URL must not contain a fragment (#): ${uri}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: `Events URL must not contain a user name or password: ${uri}` };
  }
  if (parsed.protocol === "https:") {
    return { ok: true, uri };
  }
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: true, uri };
  }
  return {
    ok: false,
    reason: `Events URL must use https:// (http:// only for localhost): ${uri}`,
  };
}

/** Every app's events URL by client id. */
export async function getClientEventsUriMap(): Promise<Map<string, string>> {
  const rows = await db
    .select({ clientId: clientEventReceiver.clientId, eventsUri: clientEventReceiver.eventsUri })
    .from(clientEventReceiver);
  return new Map(rows.map((row) => [row.clientId, row.eventsUri]));
}

export async function getClientEventsUri(clientId: string): Promise<string | null> {
  const row = await db
    .select({ eventsUri: clientEventReceiver.eventsUri })
    .from(clientEventReceiver)
    .where(eq(clientEventReceiver.clientId, clientId))
    .get();
  return row?.eventsUri ?? null;
}

/** Sets (or, with null, removes) an app's events URL. Callers validate with validateEventsUri. */
export async function setClientEventsUri(
  clientId: string,
  eventsUri: string | null,
): Promise<void> {
  if (eventsUri === null) {
    await db.delete(clientEventReceiver).where(eq(clientEventReceiver.clientId, clientId));
    return;
  }
  const updatedAt = Date.now();
  await db
    .insert(clientEventReceiver)
    .values({ clientId, eventsUri, updatedAt })
    .onConflictDoUpdate({ target: clientEventReceiver.clientId, set: { eventsUri, updatedAt } });
}

/**
 * The `eventsUri` of clients.register / clients.update: "" (or blanks) means remove it (null);
 * anything else must pass validateEventsUri (400 otherwise). Run it before changing anything.
 */
export function parseEventsUriInput(raw: string): string | null {
  if (raw.trim() === "") {
    return null;
  }
  const checked = validateEventsUri(raw);
  if (!checked.ok) {
    throw new AdminError(400, checked.reason);
  }
  return checked.uri;
}

/** Saves an app's events URL (already parsed) and audits a change; returns what is stored. */
export async function saveClientEventsUri(
  input: { clientId: string; name: string; eventsUri: string | null },
  actorEmail: string | null,
  meta: RequestMeta,
): Promise<string | null> {
  const current = await getClientEventsUri(input.clientId);
  if (current === input.eventsUri) {
    return current;
  }
  await setClientEventsUri(input.clientId, input.eventsUri);
  await logAudit({
    action: AUDIT_ACTIONS.clientUpdated,
    actorEmail,
    target: input.clientId,
    detail: input.eventsUri
      ? `${input.name}: events URL set to ${input.eventsUri}`
      : `${input.name}: events URL removed`,
    meta,
  });
  return input.eventsUri;
}

/** Deletes the rows that belong to one app (clients.delete removes them with the app), at once. */
export async function deleteClientEventRows(clientId: string): Promise<void> {
  await db.batch([
    db.delete(clientEventReceiver).where(eq(clientEventReceiver.clientId, clientId)),
    db.delete(userClientLink).where(eq(userClientLink.clientId, clientId)),
    db.delete(securityEventDelivery).where(eq(securityEventDelivery.clientId, clientId)),
  ]);
}

// ---------------------------------------------------------------------------------------------
// Which apps know a person
// ---------------------------------------------------------------------------------------------

/** Remembers that `clientId` learned who `userId` is (called from the /oauth2/token gate). */
export async function recordClientUse(
  userId: string,
  clientId: string,
  now = Date.now(),
): Promise<void> {
  await db
    .insert(userClientLink)
    .values({ userId, clientId, firstSeenAt: now, lastSeenAt: now })
    .onConflictDoUpdate({
      target: [userClientLink.userId, userClientLink.clientId],
      set: { lastSeenAt: now },
    });
}

export interface AppRef {
  clientId: string;
  name: string;
}

export interface KnownApp extends AppRef {
  /** Where to send notices; null when the app has not registered an events URL. */
  eventsUri: string | null;
}

/**
 * Every existing app that knew the person: one they consented to, hold (or held) a token for, or
 * redeemed a code or refresh token for them. Name order. Read on the primary: Better Auth may have
 * just issued a token or consent, and an app missed here is never told.
 */
export async function appsThatKnow(userId: string): Promise<Array<KnownApp>> {
  const primary = primaryDb();
  const known = primary
    .select({ clientId: userClientLink.clientId })
    .from(userClientLink)
    .where(eq(userClientLink.userId, userId))
    .union(
      primary
        .select({ clientId: oauthConsentTable.clientId })
        .from(oauthConsentTable)
        .where(eq(oauthConsentTable.userId, userId)),
    )
    .union(
      primary
        .select({ clientId: oauthAccessTokenTable.clientId })
        .from(oauthAccessTokenTable)
        .where(eq(oauthAccessTokenTable.userId, userId)),
    )
    .union(
      primary
        .select({ clientId: oauthRefreshTokenTable.clientId })
        .from(oauthRefreshTokenTable)
        .where(eq(oauthRefreshTokenTable.userId, userId)),
    );
  const rows = await primary
    .select({
      clientId: oauthClientTable.clientId,
      name: oauthClientTable.name,
      eventsUri: clientEventReceiver.eventsUri,
    })
    .from(oauthClientTable)
    .leftJoin(clientEventReceiver, eq(clientEventReceiver.clientId, oauthClientTable.clientId))
    .where(inArray(oauthClientTable.clientId, known))
    .orderBy(asc(sql`lower(coalesce(${oauthClientTable.name}, ${oauthClientTable.clientId}))`));
  return rows.map((row) => ({
    clientId: row.clientId,
    name: row.name?.trim() || row.clientId,
    eventsUri: row.eventsUri ?? null,
  }));
}

// ---------------------------------------------------------------------------------------------
// The Security Event Token
// ---------------------------------------------------------------------------------------------

/** RFC 9493 subject identifier: the person as an app knows them from its id_tokens. */
export interface IssSubSubject {
  format: "iss_sub";
  iss: string;
  sub: string;
}

/** One event in a SET: its subject, and for `identity-merged` the Remy ID it now lives on. */
export interface SecurityEventBody {
  subject: IssSubSubject;
  /** identity-merged: the kept identity (the merged `sub` no longer exists). */
  into?: IssSubSubject;
}

export interface SecurityEventClaims {
  iss: string;
  aud: string;
  jti: string;
  iat: number;
  /** Shared Signals Framework subject (top-level). */
  sub_id: IssSubSubject;
  /** One event, keyed by its URI; the subject is repeated inside (RISC style). */
  events: Record<string, SecurityEventBody>;
}

/**
 * The claims of one SET. No `exp` (RFC 8417: a SET states that something happened, it does not
 * expire; a retried SET keeps verifying) and no top-level `sub` (RFC 8417 §4.5: so a SET can never
 * pass as an id_token or access token).
 */
export function buildSecurityEvent(input: {
  issuer: string;
  clientId: string;
  sub: string;
  type: SecurityEventType;
  /** identity-merged: the kept identity's `sub`. */
  intoSub?: string;
  jti?: string;
  now?: number;
}): SecurityEventClaims {
  const subject: IssSubSubject = { format: "iss_sub", iss: input.issuer, sub: input.sub };
  const body: SecurityEventBody = input.intoSub
    ? { subject, into: { format: "iss_sub", iss: input.issuer, sub: input.intoSub } }
    : { subject };
  return {
    iss: input.issuer,
    aud: input.clientId,
    jti: input.jti ?? crypto.randomUUID(),
    iat: Math.floor((input.now ?? Date.now()) / 1000),
    sub_id: subject,
    events: { [securityEventUri(input.type)]: body },
  };
}

/** A key that signs SETs: Remy ID's current JWKS signing key, private half imported. */
export interface SetSigningKey {
  alg: string;
  kid: string;
  privateKey: CryptoKey;
}

export interface SetSigner {
  /** The `iss` of Remy ID's id_tokens, used as the SET's `iss` and the subject's `iss`. */
  issuer: string;
  sign(claims: SecurityEventClaims): Promise<string>;
}

function base64UrlJson(value: object): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/** WebCrypto parameters for the JWS algorithms Better Auth's jwt plugin can sign with. */
function signParams(alg: string, key: CryptoKey): AlgorithmIdentifier | EcdsaParams | RsaPssParams {
  switch (alg) {
    case "EdDSA":
      return { name: key.algorithm.name };
    case "ES256":
      return { name: "ECDSA", hash: "SHA-256" };
    case "ES512":
      return { name: "ECDSA", hash: "SHA-512" };
    case "RS256":
      return { name: "RSASSA-PKCS1-v1_5" };
    case "PS256":
      return { name: "RSA-PSS", saltLength: 32 };
    default:
      throw new Error(`remy-id: cannot sign security events with JWS algorithm ${alg}`);
  }
}

/** A compact JWS over the claims, `typ: secevent+jwt`, with the key's `alg` and `kid`. */
export async function signSecurityEvent(
  claims: SecurityEventClaims,
  key: SetSigningKey,
): Promise<string> {
  const header = { alg: key.alg, kid: key.kid, typ: SET_JWT_TYP };
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(claims)}`;
  const signature = await crypto.subtle.sign(
    signParams(key.alg, key.privateKey),
    key.privateKey,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
}

export function signerFromKey(issuer: string, key: SetSigningKey): SetSigner {
  return { issuer, sign: (claims) => signSecurityEvent(claims, key) };
}

/** The parts of Better Auth's context a signer reads (what `getAuth(c).$context` resolves to). */
export interface SignerAuthContext {
  baseURL: string;
  options: { plugins?: ReadonlyArray<unknown> | undefined };
}

/** A Better Auth instance (`getAuth(c)` in a route, `betterAuth(...)` in tests). */
export interface AuthWithContext {
  $context: Promise<SignerAuthContext>;
}

function jwtPluginOptions(context: SignerAuthContext): JwtOptions | undefined {
  for (const plugin of context.options.plugins ?? []) {
    if (typeof plugin === "object" && plugin !== null && "id" in plugin && plugin.id === "jwt") {
      const options: unknown = "options" in plugin ? plugin.options : undefined;
      return typeof options === "object" && options !== null ? options : undefined;
    }
  }
  return undefined;
}

/**
 * What resolveSigningKey reads of an endpoint context: only `context` (adapter, secretConfig,
 * logger), which is all oauth-provider's back-channel logout gives it too.
 */
function isSigningContext(value: unknown): value is GenericEndpointContext {
  if (typeof value !== "object" || value === null || !("context" in value)) {
    return false;
  }
  const context: unknown = value.context;
  return (
    typeof context === "object" &&
    context !== null &&
    "adapter" in context &&
    "secretConfig" in context
  );
}

/** A CryptoKey (an asymmetric key), told apart by shape: `instanceof` fails across realms. */
function isCryptoKey(key: unknown): key is CryptoKey {
  return typeof key === "object" && key !== null && "algorithm" in key && "type" in key;
}

/**
 * A signer using the same key and issuer as Remy ID's id_tokens, resolved exactly like
 * @better-auth/oauth-provider resolves them for back-channel logout tokens: the jwt plugin's
 * newest live key (minted if none is live), private half decrypted with BETTER_AUTH_SECRET.
 */
export async function setSignerFromAuth(auth: AuthWithContext): Promise<SetSigner> {
  return setSignerFromContext(await auth.$context);
}

/**
 * The same signer from inside a Better Auth endpoint or hook (`ctx.context`), e.g. a provider's
 * server-to-server notification endpoint that disables or deletes an identity.
 */
export async function setSignerFromContext(context: SignerAuthContext): Promise<SetSigner> {
  const options = jwtPluginOptions(context);
  const issuer = options?.jwt?.issuer ?? context.baseURL;
  // resolveSigningKey reads only ctx.context (adapter, secret, logger), as oauth-provider's
  // back-channel logout relies on too.
  const ctx = { context };
  if (!isSigningContext(ctx)) {
    throw new Error("remy-id: Better Auth's context has no adapter or secret to sign with");
  }
  const resolved = await resolveSigningKey(ctx, options);
  if (!resolved || !isCryptoKey(resolved.privateKey)) {
    throw new Error("remy-id: the jwt plugin has no asymmetric signing key for security events");
  }
  return signerFromKey(issuer, {
    alg: resolved.alg,
    kid: resolved.kid,
    privateKey: resolved.privateKey,
  });
}

// ---------------------------------------------------------------------------------------------
// Preparing and queueing notices
// ---------------------------------------------------------------------------------------------

export interface PreparedNotice extends AppRef {
  id: string;
  event: SecurityEventType;
  subject: string;
  email: string | null;
  token: string;
}

export interface PreparedNotices {
  event: SecurityEventType;
  notices: Array<PreparedNotice>;
  /** Apps that knew the person but have no events URL: they are not told. */
  noEventsUri: Array<AppRef>;
}

/** Apps that will be told, and apps that can't be (no events URL), as procedures report them. */
export interface NoticeSummary {
  notified: Array<AppRef>;
  noEventsUri: Array<AppRef>;
}

export function noticeSummary(prepared: PreparedNotices): NoticeSummary {
  return {
    notified: prepared.notices.map(({ clientId, name }) => ({ clientId, name })),
    noEventsUri: prepared.noEventsUri,
  };
}

/**
 * Signs one SET per app with an events URL. Writes nothing, so a signing failure leaves the
 * identity as it was. `signer` is only called when at least one app will be told.
 */
export async function prepareNotices(
  signer: () => Promise<SetSigner>,
  input: {
    event: SecurityEventType;
    userId: string;
    email: string | null;
    apps: ReadonlyArray<KnownApp>;
    /** identity-merged: the kept identity's `sub` (the SET's `into`). */
    intoUserId?: string;
    now?: number;
  },
): Promise<PreparedNotices> {
  const listening = input.apps.filter((app) => app.eventsUri !== null);
  const noEventsUri = input.apps
    .filter((app) => app.eventsUri === null)
    .map(({ clientId, name }) => ({ clientId, name }));
  if (listening.length === 0) {
    return { event: input.event, notices: [], noEventsUri };
  }
  const sign = await signer();
  const notices: Array<PreparedNotice> = [];
  for (const app of listening) {
    const claims = buildSecurityEvent({
      issuer: sign.issuer,
      clientId: app.clientId,
      sub: input.userId,
      type: input.event,
      intoSub: input.intoUserId,
      now: input.now,
    });
    notices.push({
      id: claims.jti,
      clientId: app.clientId,
      name: app.name,
      event: input.event,
      subject: input.userId,
      email: input.email,
      token: await sign.sign(claims),
    });
  }
  return { event: input.event, notices, noEventsUri };
}

export const SUPERSEDED_NOTE = "Replaced by a newer notice about the same person";

/**
 * Stores prepared SETs as pending, due now. An older pending notice about the same person for the
 * same app that this one makes pointless (SUPERSEDES) is closed as `superseded` first: the app only
 * needs the latest state (enabled after a disable it never received, or deleted), while an email
 * change never hides a disable. Returns the ids to send. One batch: all of them are queued, or none.
 */
export async function queueNotices(
  prepared: PreparedNotices,
  now = Date.now(),
): Promise<Array<string>> {
  const statements = prepared.notices.flatMap((notice) => [
    db
      .update(securityEventDelivery)
      .set({ status: "superseded", lastError: SUPERSEDED_NOTE })
      .where(
        and(
          eq(securityEventDelivery.clientId, notice.clientId),
          eq(securityEventDelivery.subject, notice.subject),
          eq(securityEventDelivery.status, "pending"),
          inArray(securityEventDelivery.event, SUPERSEDES[notice.event]),
        ),
      ),
    db.insert(securityEventDelivery).values({
      id: notice.id,
      clientId: notice.clientId,
      event: notice.event,
      subject: notice.subject,
      email: notice.email,
      token: notice.token,
      status: "pending",
      attempts: 0,
      createdAt: now,
      nextAttemptAt: now,
    }),
  ]);
  const [first, ...rest] = statements;
  if (first === undefined) {
    return [];
  }
  await db.batch([first, ...rest]);
  return prepared.notices.map((notice) => notice.id);
}

// ---------------------------------------------------------------------------------------------
// Delivering
// ---------------------------------------------------------------------------------------------

/** When to try again after `attempts` failed attempts, or null once the retry window is over. */
export function nextAttemptAt(createdAt: number, attempts: number, now: number): number | null {
  const deadline = createdAt + DELIVERY_RETRY_WINDOW_MS;
  if (now >= deadline) {
    return null;
  }
  const delay = RETRY_DELAYS_MS[Math.min(Math.max(attempts, 1), RETRY_DELAYS_MS.length) - 1];
  return Math.min(now + delay, deadline);
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface DeliverOptions {
  now?: number;
  fetch?: FetchLike;
  /** Only these notices (the ones just queued); otherwise every due notice. */
  ids?: ReadonlyArray<string>;
  limit?: number;
}

export interface DeliveryRun {
  attempted: number;
  delivered: number;
  retrying: number;
  failed: number;
}

/**
 * Claims due pending notices (a lease, so two senders don't both send one) and returns them. One
 * UPDATE … RETURNING: the claim and the read are one statement, always on the primary.
 */
function claimDue(now: number, limit: number, ids: ReadonlyArray<string> | undefined) {
  const due = and(
    eq(securityEventDelivery.status, "pending"),
    lte(securityEventDelivery.nextAttemptAt, now),
  );
  const oldestDue = db
    .select({ id: securityEventDelivery.id })
    .from(securityEventDelivery)
    .where(ids ? and(due, inJsonList(securityEventDelivery.id, ids)) : due)
    .orderBy(asc(securityEventDelivery.createdAt), asc(deliveryRowid))
    .limit(limit);
  return db
    .update(securityEventDelivery)
    .set({ nextAttemptAt: now + DELIVERY_LEASE_MS })
    .where(and(due, inArray(securityEventDelivery.id, oldestDue)))
    .returning({
      id: securityEventDelivery.id,
      clientId: securityEventDelivery.clientId,
      event: securityEventDelivery.event,
      subject: securityEventDelivery.subject,
      email: securityEventDelivery.email,
      token: securityEventDelivery.token,
      attempts: securityEventDelivery.attempts,
      createdAt: securityEventDelivery.createdAt,
    });
}

/** Keeps only printable characters and at most `max` of them (for lastError). */
function clip(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length >= max) {
      break;
    }
    const code = ch.codePointAt(0) ?? 0;
    out += code >= 0x20 && code !== 0x7f ? ch : " ";
  }
  return out.trim();
}

interface AttemptResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

/** One RFC 8935 push: POST the SET; any 2xx (202 per the RFC) means the app accepted it. */
async function pushOnce(fetchImpl: FetchLike, uri: string, token: string): Promise<AttemptResult> {
  try {
    const res = await fetchImpl(uri, {
      method: "POST",
      headers: { "content-type": SET_MEDIA_TYPE, accept: "application/json" },
      body: token,
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, status: res.status, error: null };
    }
    const body = clip(await res.text().catch(() => ""), 200);
    return { ok: false, status: res.status, error: `HTTP ${res.status}${body ? `: ${body}` : ""}` };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { ok: false, status: null, error: clip(message, 200) };
  }
}

export const NO_EVENTS_URI_ERROR = "The app has no events URL registered";

/**
 * Sends due pending notices and records each attempt: delivered, retry later (RETRY_DELAYS_MS), or
 * failed once DELIVERY_RETRY_HOURS have passed since the notice was queued (audited as
 * DELIVERY_FAILED_ACTION). The events URL is read at send time, so fixing it helps the retries.
 */
export async function deliverSecurityEvents(options: DeliverOptions = {}): Promise<DeliveryRun> {
  const now = options.now ?? Date.now();
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const run: DeliveryRun = { attempted: 0, delivered: 0, retrying: 0, failed: 0 };
  if (options.ids && options.ids.length === 0) {
    return run;
  }
  const claimed = await claimDue(now, options.limit ?? DELIVERY_BATCH, options.ids);
  if (claimed.length === 0) {
    return run;
  }
  const [uris, names] = await Promise.all([getClientEventsUriMap(), clientNames(claimed)]);

  await Promise.all(
    claimed.map(async (row) => {
      run.attempted++;
      const uri = uris.get(row.clientId);
      const result = uri
        ? await pushOnce(fetchImpl, uri, row.token)
        : { ok: false, status: null, error: NO_EVENTS_URI_ERROR };
      const attempts = row.attempts + 1;
      const at = options.now ?? Date.now();
      if (result.ok) {
        run.delivered++;
        await db
          .update(securityEventDelivery)
          .set({
            status: "delivered",
            attempts,
            lastStatus: result.status,
            lastError: null,
            lastAttemptAt: at,
            deliveredAt: at,
          })
          .where(eq(securityEventDelivery.id, row.id));
        return;
      }
      const stillPending = and(
        eq(securityEventDelivery.id, row.id),
        eq(securityEventDelivery.status, "pending"),
      );
      const next = nextAttemptAt(row.createdAt, attempts, at);
      if (next !== null) {
        run.retrying++;
        await db
          .update(securityEventDelivery)
          .set({
            attempts,
            lastStatus: result.status,
            lastError: result.error,
            lastAttemptAt: at,
            nextAttemptAt: next,
          })
          .where(stillPending);
        return;
      }
      run.failed++;
      await db
        .update(securityEventDelivery)
        .set({
          status: "failed",
          attempts,
          lastStatus: result.status,
          lastError: result.error,
          lastAttemptAt: at,
        })
        .where(stillPending);
      const app = names.get(row.clientId) ?? row.clientId;
      const phrase = isSecurityEventType(row.event)
        ? SECURITY_EVENT_PHRASE[row.event]
        : `had a ${row.event} event`;
      await logAudit({
        action: DELIVERY_FAILED_ACTION,
        actorEmail: null,
        target: row.clientId,
        detail: `Gave up telling ${app} that ${row.email ?? row.subject} ${phrase} after ${attempts} attempts in ${DELIVERY_RETRY_HOURS}h: ${result.error ?? "unknown error"}`,
      });
    }),
  );
  return run;
}

function isSecurityEventType(value: string): value is SecurityEventType {
  return value in SECURITY_EVENT_LABEL;
}

async function clientNames(
  rows: ReadonlyArray<{ clientId: string }>,
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((row) => row.clientId))];
  const found = await db
    .select({ clientId: oauthClientTable.clientId, name: oauthClientTable.name })
    .from(oauthClientTable)
    .where(inJsonList(oauthClientTable.clientId, ids));
  return new Map(found.map((row) => [row.clientId, row.name?.trim() || row.clientId]));
}

/** Deletes old finished notices; returns how many. Run by the cron after delivering. */
export async function pruneSecurityEvents(now = Date.now()): Promise<number> {
  const deleted = await db
    .delete(securityEventDelivery)
    .where(
      or(
        and(
          inArray(securityEventDelivery.status, ["delivered", "superseded"]),
          lt(securityEventDelivery.createdAt, now - DELIVERED_RETENTION_DAYS * DAY_MS),
        ),
        and(
          eq(securityEventDelivery.status, "failed"),
          lt(securityEventDelivery.createdAt, now - FAILED_RETENTION_DAYS * DAY_MS),
        ),
      ),
    )
    .returning({ id: securityEventDelivery.id });
  return deleted.length;
}

// ---------------------------------------------------------------------------------------------
// Listing (admins: notices that are pending or failed)
// ---------------------------------------------------------------------------------------------

/**
 * A stored notice as staff see it (never the token): its row, plus the app's name, the event and
 * status narrowed to the known values, and nextAttemptAt only while it is pending.
 */
export type DeliveryItem = Pick<
  typeof securityEventDelivery.$inferSelect,
  | "id"
  | "clientId"
  | "subject"
  | "email"
  | "attempts"
  | "lastStatus"
  | "lastError"
  | "createdAt"
  | "lastAttemptAt"
  | "deliveredAt"
> & {
  appName: string;
  event: SecurityEventType;
  status: DeliveryStatus;
  nextAttemptAt: number | null;
};

export interface DeliveryList {
  deliveries: Array<DeliveryItem>;
  /** Notices matching the filter; `deliveries` is the newest `limit` of them. */
  matched: number;
  /** Exact counts by status over every stored notice. */
  summary: Record<DeliveryStatus, number>;
}

function toStatus(value: string): DeliveryStatus {
  return value === "delivered" || value === "failed" || value === "superseded" ? value : "pending";
}

export async function listDeliveries(
  opts: { status?: DeliveryStatus | null; limit?: number | null } = {},
): Promise<DeliveryList> {
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 100)), 250);
  const where = opts.status ? eq(securityEventDelivery.status, opts.status) : undefined;
  const d = securityEventDelivery;
  const [rows, [matched], counts] = await db.batch([
    db
      .select({
        id: d.id,
        clientId: d.clientId,
        appName: oauthClientTable.name,
        event: d.event,
        subject: d.subject,
        email: d.email,
        status: d.status,
        attempts: d.attempts,
        lastStatus: d.lastStatus,
        lastError: d.lastError,
        createdAt: d.createdAt,
        lastAttemptAt: d.lastAttemptAt,
        nextAttemptAt: d.nextAttemptAt,
        deliveredAt: d.deliveredAt,
      })
      .from(d)
      .leftJoin(oauthClientTable, eq(oauthClientTable.clientId, d.clientId))
      .where(where)
      .orderBy(desc(d.createdAt), desc(deliveryRowid))
      .limit(limit),
    db.select({ n: count() }).from(d).where(where),
    db.select({ status: d.status, n: count() }).from(d).groupBy(d.status),
  ]);
  const summary: Record<DeliveryStatus, number> = {
    pending: 0,
    delivered: 0,
    failed: 0,
    superseded: 0,
  };
  for (const row of counts) {
    summary[toStatus(row.status)] += Number(row.n ?? 0);
  }
  return {
    deliveries: rows.map((row) => {
      const status = toStatus(row.status);
      return {
        id: row.id,
        clientId: row.clientId,
        appName: row.appName?.trim() || row.clientId,
        event: isSecurityEventType(row.event) ? row.event : "account-disabled",
        subject: row.subject,
        email: row.email ?? null,
        status,
        attempts: row.attempts,
        lastStatus: row.lastStatus,
        lastError: row.lastError,
        createdAt: row.createdAt,
        lastAttemptAt: row.lastAttemptAt,
        nextAttemptAt: status === "pending" ? row.nextAttemptAt : null,
        deliveredAt: row.deliveredAt,
      };
    }),
    matched: Number(matched?.n ?? 0),
    summary,
  };
}
