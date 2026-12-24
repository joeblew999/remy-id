// The sign-in methods of one Remy ID (plans/mobile-sign-in.md, "One person, several sign-in
// methods"): oRPC `account.methods.*` and `account.email.use`.
//
// A sign-in method is a linked provider (Better Auth's `account` row: Google, Apple) or email codes
// to the identity's own address. Codes count while they are on (setup.remove "email-otp" turns them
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
import { z } from "zod";
import { AdminError, isAdminEmail } from "./admin";
import type { D1DatabaseLike, RemyIdEnv } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { APPLE_PROVIDER_ID, isApplePrivateRelayEmail } from "./apple";
import { forgetRelayLink, relayForwardingOff } from "./apple-relay";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import {
  FRESH_SIGN_IN_HOURS,
  findUser,
  isFreshSignIn,
  noticeDetail,
  planNotices,
  sendNotices,
} from "./identity-lifecycle";
import type { LifecycleDeps } from "./identity-lifecycle";
import { providerRevokeDetail, revokeAppleLink } from "./provider-revokers";
import {
  CONNECTABLE_PROVIDERS,
  LINK_CONFLICT_CODE,
  connectCallbacks,
  maskEmail,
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

/** Provider names (English; /account shows them in its own language). */
export const PROVIDER_NAME: Readonly<Record<string, string>> = { google: "Google", apple: "Apple" };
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

export const STALE_DISCONNECT_MESSAGE = `For your safety, sign in again before disconnecting a sign-in method: this device signed in more than ${FRESH_SIGN_IN_HOURS} hours ago.`;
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

interface AccountRow {
  id: string;
  providerId: string;
  accountId: string;
  idToken: string | null;
  createdAt: number | string | null;
}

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

function toMillis(value: number | string | null): number {
  if (typeof value === "number") {
    return value;
  }
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? Number(value ?? 0) : parsed;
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
    linkedAt: toMillis(row.createdAt),
  };
}

async function readLinks(db: D1DatabaseLike, userId: string): Promise<Array<Link>> {
  const res = await db
    .prepare(
      "SELECT id, providerId, accountId, idToken, createdAt FROM account WHERE userId = ? ORDER BY createdAt, id",
    )
    .bind(userId)
    .all<AccountRow>();
  return (res.results ?? []).map(toLink);
}

function same(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

interface CodesContext {
  email: string;
  codesOn: boolean;
  relayOff: ReadonlyArray<{ appleSub: string; email: string }>;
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
  if (remaining.length > 0) {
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
  db: D1DatabaseLike,
  address: string,
  userId: string,
): Promise<{ id: string; email: string } | null> {
  return db
    .prepare("SELECT id, email FROM user WHERE lower(email) = ? AND id != ?")
    .bind(address.toLowerCase(), userId)
    .first<{ id: string; email: string }>();
}

async function addressBlocker(
  db: D1DatabaseLike,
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
  if ((await isAdminEmail(user.email, env)) || (await isAdminEmail(link.address, env))) {
    return "staff";
  }
  if (await addressOwner(db, link.address, user.id)) {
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

async function codesContext(db: D1DatabaseLike, user: { id: string; email: string }) {
  const [codesOn, relayOff] = await Promise.all([
    isEmailOtpEnabled(db),
    relayForwardingOff(db, user.id),
  ]);
  return { email: user.email, codesOn, relayOff };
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
  db: D1DatabaseLike,
  env: RemyIdEnv | undefined,
  input: MethodsInput,
  now: number = Date.now(),
): Promise<SignInMethods> {
  const user = await db
    .prepare("SELECT id, email, createdAt FROM user WHERE id = ?")
    .bind(input.userId)
    .first<{ id: string; email: string; createdAt: number | string | null }>();
  if (!user) {
    throw new AdminError(404, "Account not found");
  }
  const links = await readLinks(db, user.id);
  const ctx = await codesContext(db, user);
  const methods: Array<SignInMethod> = [];
  for (const link of links) {
    const blocked = disconnectBlocker(ctx, links, link);
    const addressBlocked = await addressBlocker(db, env, user, link);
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
    newIdentity: now - toMillis(user.createdAt) <= NEW_IDENTITY_HOURS * 60 * 60 * 1000,
  };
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
export async function startConnect(
  db: D1DatabaseLike,
  input: {
    userId: string;
    provider: ConnectableProvider;
    offered: ReadonlyArray<string>;
    starter: LinkStarter;
  },
): Promise<{ url: string }> {
  if (!input.offered.includes(input.provider)) {
    throw new AdminError(400, connectRefusal(input.provider));
  }
  const links = await readLinks(db, input.userId);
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
  db: D1DatabaseLike;
  env: RemyIdEnv | undefined;
  meta: RequestMeta;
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
  const { db } = deps;
  const user = await findUser(db, input.userId);
  const links = await readLinks(db, user.id);
  const link = links.find((candidate) => candidate.id === input.methodId);
  if (!link) {
    throw new AdminError(404, METHOD_NOT_FOUND_MESSAGE);
  }
  if (!isFreshSignIn(input.sessionCreatedAt, deps.now)) {
    throw new AdminError(403, STALE_DISCONNECT_MESSAGE);
  }
  const blocked = disconnectBlocker(await codesContext(db, user), links, link);
  if (blocked) {
    throw new AdminError(
      400,
      blocked === "relay_needs_apple" ? RELAY_NEEDS_APPLE_MESSAGE : LAST_WAY_IN_MESSAGE,
    );
  }
  const providers: Array<ProviderRevokeOutcome> = [];
  if (link.provider === APPLE_PROVIDER_ID) {
    // The apps' per-client Apple tokens carry no Apple user id: they go with the only Apple link.
    const onlyAppleLink = links.filter((l) => l.provider === APPLE_PROVIDER_ID).length === 1;
    providers.push(
      await revokeAppleLink(
        db,
        user.id,
        deps.env,
        { email: user.email, requestUrl: deps.requestUrl ?? null },
        { accountRowId: link.id, grants: onlyAppleLink },
      ),
    );
    if (onlyAppleLink) {
      await db.prepare("DELETE FROM apple_grant WHERE userId = ?").bind(user.id).run();
    }
    await forgetRelayLink(db, link.accountId);
  }
  await db.prepare("DELETE FROM account WHERE id = ? AND userId = ?").bind(link.id, user.id).run();
  const label = labelOf(link);
  await logAudit(db, {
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
  input: { userId: string; methodId: string },
): Promise<UseAddressResult> {
  const { db } = deps;
  const user = await findUser(db, input.userId);
  const link = (await readLinks(db, user.id)).find((candidate) => candidate.id === input.methodId);
  if (!link) {
    throw new AdminError(404, METHOD_NOT_FOUND_MESSAGE);
  }
  const blocked = await addressBlocker(db, deps.env, user, link);
  if (blocked === "taken" && link.address) {
    const other = await addressOwner(db, link.address, user.id);
    await logAudit(db, {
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
    await db
      .prepare('UPDATE "user" SET email = ?, emailVerified = 1, updatedAt = ? WHERE id = ?')
      .bind(address, now, user.id)
      .run();
  } catch {
    // The unique email index: another Remy ID took the address in the meantime.
    throw new AdminError(400, ADDRESS_MESSAGES.taken);
  }
  // A code asked for the old address no longer signs anyone in.
  await db
    .prepare("DELETE FROM verification WHERE identifier = ?")
    .bind(`sign-in-otp-${user.email.toLowerCase()}`)
    .run();
  await sendNotices(deps, prepared);
  const summary = noticeSummary(prepared);
  await logAudit(db, {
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
  deps: { db: D1DatabaseLike | undefined; meta: RequestMeta },
): Promise<{ error: string; errorDescription: string } | undefined> {
  const { source } = data;
  const userId = typeof data.user.id === "string" ? data.user.id : null;
  const sub = source.oauth?.profile?.sub;
  if (
    !deps.db ||
    !userId ||
    source.action !== "link-account" ||
    source.method !== "oauth" ||
    !source.oauth ||
    (typeof sub !== "string" && typeof sub !== "number")
  ) {
    return undefined;
  }
  const provider = source.oauth.providerId;
  const other = await deps.db
    .prepare(
      `SELECT u.id AS id, u.email AS email FROM account a JOIN user u ON u.id = a.userId
       WHERE a.providerId = ? AND a.accountId = ? AND a.userId != ?`,
    )
    .bind(provider, String(sub), userId)
    .first<{ id: string; email: string }>();
  if (!other) {
    return undefined;
  }
  const me = await deps.db
    .prepare("SELECT email FROM user WHERE id = ?")
    .bind(userId)
    .first<{ email: string }>();
  const name = PROVIDER_NAME[provider] ?? provider;
  await logAudit(deps.db, {
    action: AUDIT_ACTIONS.linkConflict,
    actorEmail: me?.email ?? null,
    target: provider,
    detail: `${me?.email ?? userId} tried to connect a ${name} account that is another Remy ID, ${other.email} (id ${other.id}): ask staff to merge`,
    meta: deps.meta,
  });
  return { error: LINK_CONFLICT_CODE, errorDescription: maskEmail(other.email) };
}
