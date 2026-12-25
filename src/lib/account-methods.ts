// The sign-in methods of one Remy ID (plans/mobile-sign-in.md, "One person, several sign-in
// methods"): oRPC `account.methods.*` and `account.email.use`.
//
// A sign-in method is a linked provider (Better Auth's `account` row: Google, Apple), a passkey
// (Better Auth's `passkey` row, src/lib/passkeys.ts) or email codes to the identity's own address. Codes count while they are on (setup.remove "email-otp" turns them
// off) and, for an Apple Hide My Email address, while the Apple link that address belongs to is
// still connected and Apple hasn't reported forwarding off (`apple_relay_off`). Whether a relay
// keeps forwarding once Remy ID's Apple authorization is revoked is not documented by Apple, so a
// relay address counts only with its Apple link: disconnecting that link is then refused unless
// another provider is linked.
//
// Connecting happens only while signed in (both sides proved: this session and the provider round
// trip), so the provider's email may differ from the identity's. Implicit linking at sign-in is
// Better Auth's (a verified, equal email links) and stays as it is. A provider account already
// linked to another Remy ID gets no link: src/auth.ts's validateUserInfo refuses it with
// `link_conflict` (refuseLinkConflict below) and staff can merge the two (users.merge).
//
// On Void's `db` (plans/typed-data.md). Every read of the person's links and user row goes to the
// D1 primary (primaryDb): Better Auth links and unlinks on its own primary session and never moves
// this request's bookmark, and a stale list here could let the last way in be disconnected.
import { accountTable, passkeyTable, userTable, verificationTable } from "@auth-schema";
import { appleGrant } from "@schema";
import { and, asc, count, db, eq, ne, sql } from "void/db";
import { z } from "zod";
import { tellPerson, noticeLocale } from "./account-notices";
import { AdminError } from "./admin";
import type { RemyIdEnv } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { APPLE_PROVIDER_ID, isApplePrivateRelayEmail } from "./apple";
import { forgetRelayLink, relayForwardingOff } from "./apple-relay";
import { logAudit, recordAudit } from "./audit";
import type { AuditNote, RequestMeta } from "./audit";
import {
  FRESH_SIGN_IN_HOURS,
  findUser,
  isFreshSignIn,
  noticeDetail,
  planNotices,
  sendNotices,
} from "./identity-lifecycle";
import type { LifecycleDeps } from "./identity-lifecycle";
import { primaryDb } from "./primary-db";
import { providerRevokeDetail, revokeAppleLink } from "./provider-revokers";
import {
  CONNECTABLE_PROVIDERS,
  LINK_CONFLICT_CODE,
  connectCallbacks,
  maskEmail,
  PROVIDER_NAME,
} from "./sign-in-method-types";
import type {
  AddressBlocker,
  ConnectableProvider,
  DisconnectBlocker,
  EmailCodeReason,
} from "./sign-in-method-types";
import type { ProviderRevokeOutcome } from "./provider-revokers";
import { noticeSummary } from "./security-events";
import type { NoticeSummary } from "./security-events";
import { isEmailOtpEnabled } from "./settings";
import { isStaff } from "./staff";

/** Provider names (English; /account shows them in its own language). */
/** An Apple link whose address is a private relay. */
export const APPLE_HIDE_MY_EMAIL_LABEL = "Apple · Hide My Email";

/** How new an identity is for /account's "Used Remy before with another sign-in?" hint. */
export const NEW_IDENTITY_HOURS = 24;

export interface SignInMethod {
  /** The link's id (Better Auth `account.id`), for disconnect and email.use. */
  id: string;
  provider: string;
  /** "Google", "Apple", "Apple · Hide My Email". */
  label: string;
  /** The address the provider gave with this link (from its stored id_token), if any. */
  address?: string;
  /** The provider says that address is verified. */
  addressVerified: boolean;
  /** An Apple Hide My Email address (shown in small print under the label). */
  relayAddress?: string;
  linkedAt: number;
  canDisconnect: boolean;
  blockedReason?: DisconnectBlocker;
  canUseAddress: boolean;
  addressBlockedReason?: AddressBlocker;
}

export interface SignInMethods {
  /** The address Remy ID uses (sign-in codes, the `email` claim). */
  email: string;
  emailIsRelay: boolean;
  emailCodes: { usable: boolean; reason?: EmailCodeReason };
  methods: Array<SignInMethod>;
  /** Providers this Remy ID offers that the person hasn't connected yet. */
  connectable: Array<ConnectableProvider>;
  /** This device signed in within FRESH_SIGN_IN_HOURS (disconnecting needs it). */
  signInFresh: boolean;
  /** Created within NEW_IDENTITY_HOURS: /account offers to connect an earlier sign-in. */
  newIdentity: boolean;
}

// ---------------------------------------------------------------------------------------------
// Messages (the server's words; /account shows its own translation of each case)
// ---------------------------------------------------------------------------------------------

export const STALE_CONNECT_MESSAGE = `For your safety, sign in again before connecting a sign-in method: this device signed in more than ${FRESH_SIGN_IN_HOURS} hours ago.`;
export const STALE_DISCONNECT_MESSAGE = `For your safety, sign in again before disconnecting a sign-in method: this device signed in more than ${FRESH_SIGN_IN_HOURS} hours ago.`;
export const STALE_ADDRESS_MESSAGE = `For your safety, sign in again before changing your email address: this device signed in more than ${FRESH_SIGN_IN_HOURS} hours ago.`;
export const LAST_WAY_IN_MESSAGE =
  "This is your last way into your Remy ID: connect another sign-in method first.";
export const RELAY_NEEDS_APPLE_MESSAGE =
  "Sign-in codes go to your Apple Hide My Email address, which works only while Apple is connected: connect another sign-in method, or use another address, first.";
export const METHOD_NOT_FOUND_MESSAGE = "That sign-in method isn't linked to your Remy ID.";
export const ADDRESS_MESSAGES: Readonly<Record<AddressBlocker, string>> = {
  none: "That sign-in method gave no email address.",
  unverified: "That address isn't verified by its provider, so Remy ID can't use it.",
  current: "Remy ID already uses that address.",
  staff:
    "Staff accounts are known by their address (ADMIN_EMAILS), so a staff address can't be changed here or taken over: ask an admin.",
  taken: "That address belongs to your other Remy ID. Ask the Remy team to merge the two into one.",
};

export function connectRefusal(provider: string): string {
  return `${PROVIDER_NAME[provider] ?? provider} sign-in isn't set up on this Remy ID.`;
}

export function alreadyConnectedMessage(provider: string): string {
  return `${PROVIDER_NAME[provider] ?? provider} is already connected to your Remy ID.`;
}

// ---------------------------------------------------------------------------------------------
// Reading the links
// ---------------------------------------------------------------------------------------------

/** A client whose first read goes to the D1 primary; one per call, so its reads stay consistent. */
type FreshDb = ReturnType<typeof primaryDb>;

/** The columns of a link this file reads (Better Auth's `account` row). */
const LINK_COLUMNS = {
  id: accountTable.id,
  providerId: accountTable.providerId,
  accountId: accountTable.accountId,
  idToken: accountTable.idToken,
  createdAt: accountTable.createdAt,
};

type AccountRow = Pick<
  typeof accountTable.$inferSelect,
  "id" | "providerId" | "accountId" | "idToken" | "createdAt"
>;

interface Link {
  id: string;
  provider: string;
  accountId: string;
  address: string | null;
  verified: boolean;
  relay: boolean;
  linkedAt: number;
}

/** What a link's stored id_token says about its address (Google and Apple claims). */
const LinkClaimsSchema = z.object({
  email: z.string().optional(),
  email_verified: z.union([z.boolean(), z.string()]).optional(),
  is_private_email: z.union([z.boolean(), z.string()]).optional(),
});
type LinkClaims = z.infer<typeof LinkClaimsSchema>;

/** Claims of a stored id_token, unverified (it was checked when the link was made). */
function idTokenClaims(idToken: string | null): LinkClaims {
  const segment = idToken?.split(".")[1];
  if (!segment) {
    return {};
  }
  try {
    const base64 = segment.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const parsed = LinkClaimsSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function truthy(value: boolean | string | undefined): boolean {
  return value === true || value === "true";
}

function toLink(row: AccountRow): Link {
  const claims = idTokenClaims(row.idToken);
  const address = claims.email?.trim() ? claims.email.trim().toLowerCase() : null;
  return {
    id: row.id,
    provider: row.providerId,
    accountId: row.accountId,
    address,
    verified: address !== null && truthy(claims.email_verified),
    relay:
      row.providerId === APPLE_PROVIDER_ID &&
      (truthy(claims.is_private_email) || isApplePrivateRelayEmail(address)),
    linkedAt: row.createdAt.getTime(),
  };
}

async function readLinks(fresh: FreshDb, userId: string): Promise<Array<Link>> {
  const rows = await fresh
    .select(LINK_COLUMNS)
    .from(accountTable)
    .where(eq(accountTable.userId, userId))
    .orderBy(asc(accountTable.createdAt), asc(accountTable.id));
  return rows.map(toLink);
}

function same(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

interface CodesContext {
  email: string;
  codesOn: boolean;
  relayOff: ReadonlyArray<{ appleSub: string; email: string }>;
  /** The person's passkeys: each one is a way in. */
  passkeys: number;
}

/** Whether email codes to the identity's address are a way in, given these links. */
function emailCodes(
  ctx: CodesContext,
  links: ReadonlyArray<Link>,
): { usable: boolean; reason?: EmailCodeReason } {
  if (!ctx.codesOn) {
    return { usable: false, reason: "off" };
  }
  if (!isApplePrivateRelayEmail(ctx.email)) {
    return { usable: true };
  }
  const apple = links.filter((link) => link.provider === APPLE_PROVIDER_ID);
  // The link the relay belongs to: the one that gave this address (an older link may have stored
  // an id_token without the address: then any Apple link counts).
  const holder =
    apple.find((link) => same(link.address, ctx.email)) ??
    apple.find((link) => link.address === null);
  if (!holder) {
    return { usable: false, reason: "relay_unlinked" };
  }
  const off = ctx.relayOff.some(
    (row) => row.appleSub === holder.accountId || same(row.email, ctx.email),
  );
  return off ? { usable: false, reason: "relay_forwarding_off" } : { usable: true };
}

/** Why `link` can't be disconnected (the last-way-in rule), or null. */
function disconnectBlocker(
  ctx: CodesContext,
  links: ReadonlyArray<Link>,
  link: Link,
): DisconnectBlocker | null {
  const remaining = links.filter((other) => other.id !== link.id);
  if (remaining.length > 0 || ctx.passkeys > 0) {
    return null;
  }
  if (emailCodes(ctx, remaining).usable) {
    return null;
  }
  return emailCodes(ctx, links).usable && isApplePrivateRelayEmail(ctx.email)
    ? "relay_needs_apple"
    : "last_way_in";
}

async function addressOwner(
  fresh: FreshDb,
  address: string,
  userId: string,
): Promise<{ id: string; email: string } | undefined> {
  return fresh
    .select({ id: userTable.id, email: userTable.email })
    .from(userTable)
    .where(and(eq(sql`lower(${userTable.email})`, address.toLowerCase()), ne(userTable.id, userId)))
    .limit(1)
    .get();
}

async function addressBlocker(
  fresh: FreshDb,
  env: RemyIdEnv | undefined,
  user: { id: string; email: string },
  link: Link,
): Promise<AddressBlocker | null> {
  if (!link.address) {
    return "none";
  }
  if (!link.verified) {
    return "unverified";
  }
  if (same(link.address, user.email)) {
    return "current";
  }
  if ((await isStaff(user.email, env)) || (await isStaff(link.address, env))) {
    return "staff";
  }
  if (await addressOwner(fresh, link.address, user.id)) {
    return "taken";
  }
  return null;
}

function labelOf(link: Link): string {
  if (link.provider === APPLE_PROVIDER_ID && link.relay) {
    return APPLE_HIDE_MY_EMAIL_LABEL;
  }
  return PROVIDER_NAME[link.provider] ?? link.provider;
}

/** How many passkeys the person has (the passkey table's userId index), on the primary. */
export async function passkeyCount(fresh: FreshDb, userId: string): Promise<number> {
  const row = await fresh
    .select({ n: count() })
    .from(passkeyTable)
    .where(eq(passkeyTable.userId, userId))
    .get();
  return Number(row?.n ?? 0);
}

async function codesContext(user: { id: string; email: string }): Promise<CodesContext> {
  const [codesOn, relayOff, passkeys] = await Promise.all([
    isEmailOtpEnabled(),
    relayForwardingOff(user.id),
    passkeyCount(primaryDb(), user.id),
  ]);
  return { email: user.email, codesOn, relayOff, passkeys };
}

/** The person's ways in, counted (src/lib/passkeys.ts: never remove the last one). */
export interface WaysIn {
  links: number;
  passkeys: number;
  codesUsable: boolean;
}

/** The ways into this identity right now: its links, its passkeys, and email codes. */
export async function waysIn(userId: string): Promise<WaysIn> {
  const fresh = primaryDb();
  const user = await fresh
    .select({ id: userTable.id, email: userTable.email })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .get();
  if (!user) {
    throw new AdminError(404, "Account not found");
  }
  const links = await readLinks(fresh, user.id);
  const ctx = await codesContext(user);
  return {
    links: links.length,
    passkeys: ctx.passkeys,
    codesUsable: emailCodes(ctx, links).usable,
  };
}

/** Whether a passkey may go: another passkey, a link or email codes still let the person in. */
export function canRemovePasskey(ways: WaysIn): boolean {
  return ways.passkeys > 1 || ways.links > 0 || ways.codesUsable;
}

export interface MethodsInput {
  userId: string;
  /** When this device signed in (ms; sessionSignedInAt). */
  sessionCreatedAt: number;
  /** Providers Better Auth offers right now (configured, or local fakes). */
  offered: ReadonlyArray<string>;
}

/** account.methods.list. */
export async function listMethods(
  env: RemyIdEnv | undefined,
  input: MethodsInput,
  now: number = Date.now(),
): Promise<SignInMethods> {
  const fresh = primaryDb();
  const user = await fresh
    .select({ id: userTable.id, email: userTable.email, createdAt: userTable.createdAt })
    .from(userTable)
    .where(eq(userTable.id, input.userId))
    .get();
  if (!user) {
    throw new AdminError(404, "Account not found");
  }
  const links = await readLinks(fresh, user.id);
  const ctx = await codesContext(user);
  const methods: Array<SignInMethod> = [];
  for (const link of links) {
    const blocked = disconnectBlocker(ctx, links, link);
    const addressBlocked = await addressBlocker(fresh, env, user, link);
    methods.push({
      id: link.id,
      provider: link.provider,
      label: labelOf(link),
      ...(link.address ? { address: link.address } : null),
      addressVerified: link.verified,
      ...(link.relay && link.address ? { relayAddress: link.address } : null),
      linkedAt: link.linkedAt,
      canDisconnect: blocked === null,
      ...(blocked ? { blockedReason: blocked } : null),
      canUseAddress: addressBlocked === null,
      ...(addressBlocked ? { addressBlockedReason: addressBlocked } : null),
    });
  }
  const linked = new Set(links.map((link) => link.provider));
  return {
    email: user.email,
    emailIsRelay: isApplePrivateRelayEmail(user.email),
    emailCodes: emailCodes(ctx, links),
    methods,
    connectable: CONNECTABLE_PROVIDERS.filter(
      (provider) => input.offered.includes(provider) && !linked.has(provider),
    ),
    signInFresh: isFreshSignIn(input.sessionCreatedAt, now),
    newIdentity: now - user.createdAt.getTime() <= NEW_IDENTITY_HOURS * 60 * 60 * 1000,
  };
}

/** account.export: the person's links as stored (provider, its account id, the address): never a token. */
export async function linksForExport(userId: string): Promise<
  Array<{
    providerId: string;
    accountId: string;
    createdAt: number;
    label: string;
    address: string | null;
    addressVerified: boolean;
  }>
> {
  const links = await readLinks(primaryDb(), userId);
  return links.map((link) => ({
    providerId: link.provider,
    accountId: link.accountId,
    createdAt: link.linkedAt,
    label: labelOf(link),
    address: link.address,
    addressVerified: link.verified,
  }));
}

// ---------------------------------------------------------------------------------------------
// Connect
// ---------------------------------------------------------------------------------------------

/** What account.methods.connect needs from Better Auth (src/app/account-auth.ts). */
export interface LinkStarter {
  linkSocial(input: {
    provider: ConnectableProvider;
    callbackURL: string;
    errorCallbackURL: string;
  }): Promise<{ url: string }>;
}

/** account.methods.connect: the provider's authorize URL, for a provider not yet connected. */
export async function startConnect(input: {
  userId: string;
  provider: ConnectableProvider;
  offered: ReadonlyArray<string>;
  starter: LinkStarter;
  sessionCreatedAt: number;
  now?: number;
}): Promise<{ url: string }> {
  if (!isFreshSignIn(input.sessionCreatedAt, input.now)) {
    throw new AdminError(403, STALE_CONNECT_MESSAGE);
  }
  if (!input.offered.includes(input.provider)) {
    throw new AdminError(400, connectRefusal(input.provider));
  }
  const links = await readLinks(primaryDb(), input.userId);
  if (links.some((link) => link.provider === input.provider)) {
    throw new AdminError(400, alreadyConnectedMessage(input.provider));
  }
  const { url } = await input.starter.linkSocial({
    provider: input.provider,
    ...connectCallbacks(input.provider),
  });
  if (!url) {
    throw new AdminError(500, "Could not start connecting: the provider gave no address.");
  }
  return { url };
}

// ---------------------------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------------------------

export interface DisconnectResult {
  ok: true;
  methodId: string;
  provider: string;
  label: string;
  /** Apple: Remy ID asked Apple to revoke the link (a failure is retried for 24 hours). */
  providers: Array<ProviderRevokeOutcome>;
}

export interface MethodDeps {
  env: RemyIdEnv | undefined;
  meta: RequestMeta;
  /** The procedure's audit note (src/app/rpc.ts recordAudit). */
  audit?: AuditNote;
  /** The request's URL: a local Remy ID may stand in fake providers (src/lib/dev-providers.ts). */
  requestUrl?: string | null;
  now?: number;
}

/**
 * account.methods.disconnect: a fresh sign-in, and never the last way in. An Apple link is revoked
 * at Apple first (as when an identity is deleted), then the link goes; audited.
 */
export async function disconnectMethod(
  deps: MethodDeps,
  input: { userId: string; methodId: string; sessionCreatedAt: number },
): Promise<DisconnectResult> {
  const fresh = primaryDb();
  const user = await findUser(input.userId);
  const links = await readLinks(fresh, user.id);
  const link = links.find((candidate) => candidate.id === input.methodId);
  if (!link) {
    throw new AdminError(404, METHOD_NOT_FOUND_MESSAGE);
  }
  if (!isFreshSignIn(input.sessionCreatedAt, deps.now)) {
    throw new AdminError(403, STALE_DISCONNECT_MESSAGE);
  }
  const blocked = disconnectBlocker(await codesContext(user), links, link);
  if (blocked) {
    throw new AdminError(
      400,
      blocked === "relay_needs_apple" ? RELAY_NEEDS_APPLE_MESSAGE : LAST_WAY_IN_MESSAGE,
    );
  }
  const providers: Array<ProviderRevokeOutcome> = [];
  const apple = link.provider === APPLE_PROVIDER_ID;
  // The apps' per-client Apple tokens carry no Apple user id: they go with the only Apple link.
  const onlyAppleLink = apple && links.filter((l) => l.provider === APPLE_PROVIDER_ID).length === 1;
  if (apple) {
    providers.push(
      await revokeAppleLink(
        user.id,
        deps.env,
        { email: user.email, requestUrl: deps.requestUrl ?? null },
        { accountRowId: link.id, grants: onlyAppleLink },
      ),
    );
  }
  // The link and (with the only Apple link) the apps' Apple tokens go together, or not at all.
  const unlink = db
    .delete(accountTable)
    .where(and(eq(accountTable.id, link.id), eq(accountTable.userId, user.id)));
  if (onlyAppleLink) {
    await db.batch([db.delete(appleGrant).where(eq(appleGrant.userId, user.id)), unlink]);
  } else {
    await unlink;
  }
  if (apple) {
    await forgetRelayLink(link.accountId);
  }
  const label = labelOf(link);
  // The person is told by email, after the response (src/lib/account-notices.ts).
  tellPerson({ env: deps.env, now: deps.now }, await noticeLocale(user.id), [
    { kind: "method-removed", to: user.email, email: user.email, provider: link.provider },
  ]);
  await recordAudit(deps.audit, {
    action: AUDIT_ACTIONS.methodDisconnected,
    actorEmail: user.email,
    target: link.provider,
    detail: `Disconnected ${label}${link.address ? ` (${link.address})` : ""} from ${user.email}${providerRevokeDetail(providers)}`,
    meta: deps.meta,
  });
  return { ok: true, methodId: link.id, provider: link.provider, label, providers };
}

// ---------------------------------------------------------------------------------------------
// The address Remy ID uses
// ---------------------------------------------------------------------------------------------

export interface UseAddressResult extends NoticeSummary {
  ok: true;
  email: string;
  previousEmail: string;
}

/**
 * account.email.use: makes a linked method's verified address the identity's. Refused for a staff
 * address (either side) and for an address another Remy ID has (the "ask staff to merge" case,
 * audited as account.link_conflict). The apps that know the person get `identifier-changed` and
 * read the new address from userinfo.
 */
export async function useMethodAddress(
  deps: LifecycleDeps,
  input: { userId: string; methodId: string; sessionCreatedAt: number },
): Promise<UseAddressResult> {
  if (!isFreshSignIn(input.sessionCreatedAt, deps.now)) {
    throw new AdminError(403, STALE_ADDRESS_MESSAGE);
  }
  const fresh = primaryDb();
  const user = await findUser(input.userId);
  const link = (await readLinks(fresh, user.id)).find(
    (candidate) => candidate.id === input.methodId,
  );
  if (!link) {
    throw new AdminError(404, METHOD_NOT_FOUND_MESSAGE);
  }
  const blocked = await addressBlocker(fresh, deps.env, user, link);
  if (blocked === "taken" && link.address) {
    const other = await addressOwner(fresh, link.address, user.id);
    await recordAudit(deps.audit, {
      action: AUDIT_ACTIONS.linkConflict,
      actorEmail: user.email,
      target: link.provider,
      detail: `${user.email} asked to use ${link.address} (from ${labelOf(link)}), which is another Remy ID (id ${other?.id ?? "?"}): ask staff to merge`,
      meta: deps.meta,
    });
  }
  if (blocked || !link.address) {
    throw new AdminError(400, ADDRESS_MESSAGES[blocked ?? "none"]);
  }
  const address = link.address;
  // Signed first: a signing failure changes nothing.
  const prepared = await planNotices(deps, user, "identifier-changed");
  const now = deps.now ?? Date.now();
  try {
    // One batch: the new address, and no code asked for the old address signs anyone in any more.
    await db.batch([
      db
        .update(userTable)
        .set({ email: address, emailVerified: true, updatedAt: new Date(now) })
        .where(eq(userTable.id, user.id)),
      db
        .delete(verificationTable)
        .where(eq(verificationTable.identifier, `sign-in-otp-${user.email.toLowerCase()}`)),
    ]);
  } catch {
    // The unique email index: another Remy ID took the address in the meantime.
    throw new AdminError(400, ADDRESS_MESSAGES.taken);
  }
  await sendNotices(deps, prepared);
  // Both addresses are told by email, after the response (src/lib/account-notices.ts): the old
  // one is where a takeover would be noticed.
  tellPerson({ env: deps.env, now }, await noticeLocale(user.id), [
    { kind: "email-changed", to: user.email, email: address, previous: user.email },
    { kind: "email-changed", to: address, email: address, previous: user.email },
  ]);
  const summary = noticeSummary(prepared);
  await recordAudit(deps.audit, {
    action: AUDIT_ACTIONS.emailChanged,
    actorEmail: address,
    target: user.email,
    detail: `${user.email} now uses ${address} (from ${labelOf(link)}; id ${user.id}); ${noticeDetail(summary)}`,
    meta: deps.meta,
  });
  return { ok: true, email: address, previousEmail: user.email, ...summary };
}

// ---------------------------------------------------------------------------------------------
// A provider account that is already another Remy ID (src/auth.ts validateUserInfo)
// ---------------------------------------------------------------------------------------------

/** What Better Auth hands validateUserInfo (only what this reads). */
export interface LinkValidation {
  user: { id?: unknown; email?: unknown };
  source: {
    action: string;
    method: string;
    oauth?: { providerId: string; profile?: { sub?: unknown } | undefined } | undefined;
  };
}

/**
 * validateUserInfo for explicit links (account.methods.connect's callback): a provider account
 * already linked to another Remy ID is refused with `link_conflict`, its description the other
 * identity's masked address, and audited (account.link_conflict) so staff can merge. Better Auth
 * would refuse it anyway (account_already_linked_to_different_user); this names the other identity.
 * Implicit linking at sign-in never gets here with an owned account (that is a sign-in).
 */
export async function refuseLinkConflict(
  data: LinkValidation,
  deps: { meta: RequestMeta },
): Promise<{ error: string; errorDescription: string } | undefined> {
  const { source } = data;
  const userId = typeof data.user.id === "string" ? data.user.id : null;
  const sub = source.oauth?.profile?.sub;
  if (
    !userId ||
    source.action !== "link-account" ||
    source.method !== "oauth" ||
    !source.oauth ||
    (typeof sub !== "string" && typeof sub !== "number")
  ) {
    return undefined;
  }
  const provider = source.oauth.providerId;
  const fresh = primaryDb();
  const other = await fresh
    .select({ id: userTable.id, email: userTable.email })
    .from(accountTable)
    .innerJoin(userTable, eq(userTable.id, accountTable.userId))
    .where(
      and(
        eq(accountTable.providerId, provider),
        eq(accountTable.accountId, String(sub)),
        ne(accountTable.userId, userId),
      ),
    )
    .limit(1)
    .get();
  if (!other) {
    return undefined;
  }
  const me = await fresh
    .select({ email: userTable.email })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .get();
  const name = PROVIDER_NAME[provider] ?? provider;
  await logAudit({
    action: AUDIT_ACTIONS.linkConflict,
    actorEmail: me?.email ?? null,
    target: provider,
    detail: `${me?.email ?? userId} tried to connect a ${name} account that is another Remy ID, ${other.email} (id ${other.id}): ask staff to merge`,
    meta: deps.meta,
  });
  return { error: LINK_CONFLICT_CODE, errorDescription: maskEmail(other.email) };
}

export { PROVIDER_NAME };
