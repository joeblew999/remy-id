// Disabling, enabling and deleting an identity (plans/identity-lifecycle.md; gaps 4 and 5 of
// plans/remy-sport-on-remy-id.md), and the gates src/auth.ts runs so a disabled identity gets in
// nowhere. Every change tells the apps that knew the person (src/lib/security-events.ts).
//
// Disabled (users.disable) is Remy ID's own switch, separate from any app's suspensions: no sign-in
// by any method (email code, Google, Apple: all of them create a session, and the session-create
// hook refuses it), every session and app token revoked, no code at /oauth2/authorize and no
// tokens at /oauth2/token. ADMIN_EMAILS addresses can never be disabled (lockout protection), and
// the gates let them through even if a row somehow exists.
//
// Deleted (users.delete by an admin, account.delete by the person) removes the identity with its
// sessions, linked sign-in accounts, app tokens and consents; audit entries stay (they hold the
// email and id as text). An admin can delete only an identity that is already disabled (Disable is
// the reversible off switch, Delete the cleanup), never an ADMIN_EMAILS address; the last staff
// account can never delete itself.
//
// Queries run on Void's `db` (plans/typed-data.md): `disabledUser` and the notice tables from
// @schema, Better Auth's tables from @auth-schema. Whether someone is disabled, and anything Better
// Auth may have just written (the user, their sessions), is read on the primary (primaryDb).
import {
  accountTable,
  oauthAccessTokenTable,
  oauthClientTable,
  oauthConsentTable,
  oauthRefreshTokenTable,
  passkeyTable,
  sessionTable,
  userTable,
  verificationTable,
} from "@auth-schema";
import { appleGrant, appleRelayOff, disabledUser, staffMember, userClientLink } from "@schema";
import type { GenericEndpointContext } from "better-auth";
import { APIError, getSessionFromCtx } from "better-auth/api";
import { and, count, db, eq, gte, inArray, lt, ne, or, sql } from "void/db";
import { logger } from "void/log";
import { noticeLocale, tellPerson } from "./account-notices";
import { AdminError, isBootstrapStaff, readAdminEmails } from "../admin/admin";
import {
  AUDIT_ACTIONS,
  userDeleteBlockerText,
  userDisableBlockerText,
} from "../admin/admin-catalog";
import type { RemyIdEnv } from "../admin/admin";
import { extractRequestMeta, logAudit, recordAudit } from "../admin/audit";
import type { AuditNote, RequestMeta } from "../admin/audit";
import { cappedCount } from "../shared/keyset";
import { forgetStaff } from "../admin/staff";
import {
  appsThatKnow,
  deliverSecurityEvents,
  enqueueNotices,
  inJsonList,
  noticeSummary,
  prepareNotices,
  queueNotices,
  recordClientUse,
} from "../auth/security-events";
import type {
  AppRef,
  FetchLike,
  NoticeSummary,
  PreparedNotices,
  SetSigner,
} from "../auth/security-events";
import type { SecurityEventType } from "../auth/security-event-types";
import {
  STAFF_ONLY_DENIED_ACTION,
  accessDeniedUrl,
  grantOwner,
  grantOwnerEmail,
  isRegisteredRedirectUri,
  stringField,
  wantsJson,
} from "../admin/staff-gate";
import type { FetchRedirect } from "../admin/staff-gate";
import { providerRevokeDetail, revokeProviders } from "../auth/provider-revokers";
import type { ProviderRevokeOutcome, ProviderRevoker } from "../auth/provider-revokers";
import { revokeUserSessions } from "./users";

import { ACCOUNT_DISABLED_CODE, ACCOUNT_DISABLED_MESSAGE } from "./account-disabled";

export {
  ACCOUNT_DISABLED_CODE,
  ACCOUNT_DISABLED_MESSAGE,
  isAccountDisabledRefusal,
} from "./account-disabled";

/** Audit actions written here (AUDIT_ACTIONS; "blocked" counts as a failure). */
export const IDENTITY_AUDIT_ACTIONS = {
  userDisabled: AUDIT_ACTIONS.userDisabled,
  userEnabled: AUDIT_ACTIONS.userEnabled,
  userDeleted: AUDIT_ACTIONS.userDeleted,
  signInBlocked: AUDIT_ACTIONS.signInBlocked,
} as const;

/** How recent a sign-in must be to delete your own Remy ID (Better Auth's default session.freshAge). */
export const FRESH_SIGN_IN_HOURS = 24;

// ---------------------------------------------------------------------------------------------
// The disabled table
// ---------------------------------------------------------------------------------------------

export type DisabledInfo = Pick<
  typeof disabledUser.$inferSelect,
  "disabledAt" | "disabledBy" | "reason"
>;

/**
 * Whether the identity is disabled, read on the primary (a lagging replica must never let a
 * disabled identity in). A failed read throws: callers on the sign-in path fail closed.
 */
export async function isUserDisabled(userId: string): Promise<boolean> {
  const row = await db
    .select({ userId: disabledUser.userId })
    .from(disabledUser)
    .where(eq(disabledUser.userId, userId))
    .get();
  return row !== undefined;
}

/** Disabled state for a page of users (users.list). */
export async function disabledUsers(
  userIds: ReadonlyArray<string>,
): Promise<Map<string, DisabledInfo>> {
  if (userIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({
      userId: disabledUser.userId,
      disabledAt: disabledUser.disabledAt,
      disabledBy: disabledUser.disabledBy,
      reason: disabledUser.reason,
    })
    .from(disabledUser)
    .where(inJsonList(disabledUser.userId, userIds));
  return new Map(
    rows.map(({ userId, disabledAt, disabledBy, reason }) => [
      userId,
      { disabledAt, disabledBy, reason },
    ]),
  );
}

/** How many identities are disabled (users.list summary), stopping at COUNT_CAP (src/lib/keyset.ts). */
export async function countDisabledUsers(): Promise<number> {
  const [row] = await cappedCount(
    disabledUser,
    inArray(disabledUser.userId, db.select({ id: userTable.id }).from(userTable)),
  );
  return Number(row?.n ?? 0);
}

// ---------------------------------------------------------------------------------------------
// Refusal rules (shared with the Web, which hides what the server would refuse)
// ---------------------------------------------------------------------------------------------

/** Why users.disable refuses this person, or null when they may be disabled. */
export const userDisableBlocker = userDisableBlockerText;

/** Why users.delete (admin) refuses this person, or null when they may be deleted. */
export const userDeleteBlocker = userDeleteBlockerText;

// ---------------------------------------------------------------------------------------------
// Procedures
// ---------------------------------------------------------------------------------------------

export interface LifecycleDeps {
  env: RemyIdEnv | undefined;
  /** Remy ID's SET signer (setSignerFromAuth); only called when at least one app will be told. */
  signer: () => Promise<SetSigner>;
  /** Runs the first delivery attempt after the response (waitUntil); tests can await it. */
  defer: (work: Promise<unknown>) => void;
  fetch?: FetchLike;
  meta: RequestMeta;
  /** The procedure's audit note (src/app/rpc.ts); without one (Apple's notices) each change is its own row. */
  audit?: AuditNote;
  now?: number;
  /** Sign-in providers to revoke on delete (default: PROVIDER_REVOKERS; tests pass their own). */
  providerRevokers?: ReadonlyArray<ProviderRevoker>;
  /** The request's URL: a local Remy ID may stand in fake providers (src/lib/dev-providers.ts). */
  requestUrl?: string | null;
}

export type UserRow = Pick<typeof userTable.$inferSelect, "id" | "email">;

/** The identity a procedure acts on, read on the primary (Better Auth may have just created it). */
export async function findUser(userId: string): Promise<UserRow> {
  const user = await db
    .select({ id: userTable.id, email: userTable.email })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .get();
  if (!user) {
    throw new AdminError(404, "User not found");
  }
  return user;
}

function names(apps: ReadonlyArray<AppRef>): string {
  return apps.map((app) => app.name).join(", ");
}

/** "told 2 apps (Remy Sport, Remy Docs); 1 app has no events URL (Wingpost)" for audit details. */
export function noticeDetail(summary: NoticeSummary): string {
  const told =
    summary.notified.length === 0
      ? "told no apps"
      : `told ${summary.notified.length} ${summary.notified.length === 1 ? "app" : "apps"} (${names(summary.notified)})`;
  const missing =
    summary.noEventsUri.length === 0
      ? ""
      : `; ${summary.noEventsUri.length} ${summary.noEventsUri.length === 1 ? "app has" : "apps have"} no events URL (${names(summary.noEventsUri)})`;
  return `${told}${missing}`;
}

/**
 * Signs one notice per app that knew `user` (nothing is written, so a signing failure changes
 * nothing). identity-merged names the kept identity as `intoUserId`.
 */
export async function planNotices(
  deps: LifecycleDeps,
  user: UserRow,
  event: SecurityEventType,
  intoUserId?: string,
): Promise<PreparedNotices> {
  const apps = await appsThatKnow(user.id);
  return prepareNotices(deps.signer, {
    event,
    userId: user.id,
    email: user.email,
    apps,
    intoUserId,
    now: deps.now,
  });
}

/** Stores the signed notices and hands their first delivery attempt to `defer`. */
export async function sendNotices(deps: LifecycleDeps, prepared: PreparedNotices): Promise<void> {
  const ids = await queueNotices(prepared, deps.now);
  // One `notices` queue message per app and notice; without a queue, the first attempt right away.
  if (ids.length > 0 && !(await enqueueNotices(ids))) {
    deps.defer(deliverSecurityEvents({ ids, fetch: deps.fetch, now: deps.now }));
  }
}

export interface DisableUserResult extends NoticeSummary {
  ok: true;
  userId: string;
  email: string;
  disabledAt: number;
  /** Rows removed by signing them out everywhere (same as users.revokeSessions). */
  sessions: number;
  accessTokens: number;
  refreshTokens: number;
}

/**
 * users.disable: refuses ADMIN_EMAILS and an identity already disabled; otherwise disables it,
 * revokes every session and app token, tells the apps that knew the person (account-disabled)
 * and audits user.disabled. The disabled row is written first, so if signing out fails part-way
 * the gates already refuse the person everywhere.
 */
export async function disableUser(
  deps: LifecycleDeps,
  input: { userId: string; reason?: string | null; actorEmail: string | null },
): Promise<DisableUserResult> {
  const user = await findUser(input.userId);
  const blocker = userDisableBlocker({
    email: user.email,
    isAdmin: await isBootstrapStaff(user.email, deps.env),
    disabled: await isUserDisabled(user.id),
  });
  if (blocker) {
    throw new AdminError(400, blocker);
  }
  const prepared = await planNotices(deps, user, "account-disabled");
  const disabledAt = deps.now ?? Date.now();
  const reason = input.reason?.trim() || null;
  await db.batch([
    db
      .insert(disabledUser)
      .values({ userId: user.id, disabledAt, disabledBy: input.actorEmail, reason }),
    db.delete(staffMember).where(eq(staffMember.email, user.email.toLowerCase())),
  ]);
  forgetStaff(user.email);
  const revoked = await revokeUserSessions(user.id, input.actorEmail, deps.meta, deps.audit);
  await sendNotices(deps, prepared);
  const summary = noticeSummary(prepared);
  await recordAudit(deps.audit, {
    action: IDENTITY_AUDIT_ACTIONS.userDisabled,
    actorEmail: input.actorEmail,
    target: user.email,
    detail: `Disabled ${user.email} everywhere (id ${user.id}); ${noticeDetail(summary)}${reason ? `; reason: ${reason}` : ""}`,
    meta: deps.meta,
  });
  return {
    ok: true,
    userId: user.id,
    email: user.email,
    disabledAt,
    sessions: revoked.sessions,
    accessTokens: revoked.accessTokens,
    refreshTokens: revoked.refreshTokens,
    ...summary,
  };
}

export interface EnableUserResult extends NoticeSummary {
  ok: true;
  userId: string;
  email: string;
}

/** users.enable: lets a disabled identity sign in again and tells its apps (account-enabled). */
export async function enableUser(
  deps: LifecycleDeps,
  input: { userId: string; actorEmail: string | null },
): Promise<EnableUserResult> {
  const user = await findUser(input.userId);
  if (!(await isUserDisabled(user.id))) {
    throw new AdminError(400, `${user.email} is not disabled.`);
  }
  const prepared = await planNotices(deps, user, "account-enabled");
  await db.delete(disabledUser).where(eq(disabledUser.userId, user.id));
  await sendNotices(deps, prepared);
  const summary = noticeSummary(prepared);
  await recordAudit(deps.audit, {
    action: IDENTITY_AUDIT_ACTIONS.userEnabled,
    actorEmail: input.actorEmail,
    target: user.email,
    detail: `Enabled ${user.email} again (id ${user.id}); ${noticeDetail(summary)}`,
    meta: deps.meta,
  });
  return { ok: true, userId: user.id, email: user.email, ...summary };
}

/** What deleting an identity removed with it. */
export interface PurgedRows {
  sessions: number;
  accounts: number;
  accessTokens: number;
  refreshTokens: number;
  consents: number;
}

export interface DeleteUserResult extends NoticeSummary, PurgedRows {
  ok: true;
  userId: string;
  email: string;
  /** Sign-in providers told to revoke the person's tokens (Apple requires it), best effort. */
  providers: Array<ProviderRevokeOutcome>;
}

/**
 * Deletes the identity and everything that hangs off it in one batch (all or nothing, so a failure
 * leaves the identity whole, to delete again), children first and the user row last. Apps it
 * registered are kept (their oauthClient.userId is cleared: the foreign key would otherwise delete
 * them with the user).
 */
export async function purgeIdentity(user: UserRow): Promise<PurgedRows> {
  const email = user.email.toLowerCase();
  const [accessTokens, refreshTokens, consents, sessions, accounts] = await db.batch([
    // Access tokens before refresh tokens: deleting a refresh token cascades to its access tokens.
    db
      .delete(oauthAccessTokenTable)
      .where(eq(oauthAccessTokenTable.userId, user.id))
      .returning({ id: oauthAccessTokenTable.id }),
    db
      .delete(oauthRefreshTokenTable)
      .where(eq(oauthRefreshTokenTable.userId, user.id))
      .returning({ id: oauthRefreshTokenTable.id }),
    db
      .delete(oauthConsentTable)
      .where(eq(oauthConsentTable.userId, user.id))
      .returning({ id: oauthConsentTable.id }),
    db
      .delete(sessionTable)
      .where(eq(sessionTable.userId, user.id))
      .returning({ id: sessionTable.id }),
    db
      .delete(accountTable)
      .where(eq(accountTable.userId, user.id))
      .returning({ id: accountTable.id }),
    db.delete(passkeyTable).where(eq(passkeyTable.userId, user.id)),
    // Unused email codes (Better Auth's emailOTP: "<type>-otp-<email>", and a new address's
    // "change-email-otp-<user id>:<new address>", a range on the identifier index) and unredeemed
    // authorization codes issued to this person (a JSON value naming their userId).
    db
      .delete(verificationTable)
      .where(
        or(
          inArray(verificationTable.identifier, [
            `sign-in-otp-${email}`,
            `email-verification-otp-${email}`,
            `forget-password-otp-${email}`,
          ]),
          and(
            gte(verificationTable.identifier, `change-email-otp-${user.id}:`),
            lt(verificationTable.identifier, `change-email-otp-${user.id};`),
          ),
          sql`(json_valid(${verificationTable.value}) and json_extract(${verificationTable.value}, '$.userId') = ${user.id})`,
        ),
      ),
    db.delete(userClientLink).where(eq(userClientLink.userId, user.id)),
    db.delete(disabledUser).where(eq(disabledUser.userId, user.id)),
    db.delete(staffMember).where(eq(staffMember.email, email)),
    // The per-app Apple refresh tokens (src/lib/token-exchange.ts): revoked (or queued for a retry,
    // src/lib/provider-revocations.ts) before this runs.
    db.delete(appleGrant).where(eq(appleGrant.userId, user.id)),
    // The person's Apple relay state (src/lib/apple-relay.ts).
    db.delete(appleRelayOff).where(eq(appleRelayOff.userId, user.id)),
    db.update(oauthClientTable).set({ userId: null }).where(eq(oauthClientTable.userId, user.id)),
    db.delete(userTable).where(eq(userTable.id, user.id)),
  ]);
  forgetStaff(email);
  return {
    sessions: sessions.length,
    accounts: accounts.length,
    accessTokens: accessTokens.length,
    refreshTokens: refreshTokens.length,
    consents: consents.length,
  };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function removedDetail(rows: PurgedRows): string {
  return `removed ${plural(rows.sessions, "session")}, ${plural(rows.accounts, "linked sign-in")}, ${plural(rows.accessTokens, "access token")}, ${plural(rows.refreshTokens, "refresh token")} and ${plural(rows.consents, "consent")}`;
}

/**
 * Signs the notices first (nothing is deleted if that fails), tells the sign-in providers to revoke
 * the person's tokens (best effort; their `account` rows still hold them), deletes, then queues the
 * notices.
 */
async function deleteIdentity(
  deps: LifecycleDeps,
  user: UserRow,
  actorEmail: string | null,
  how: { words: string; by: "self" | "staff" },
  reason?: string | null,
): Promise<DeleteUserResult> {
  const prepared = await planNotices(deps, user, "account-purged");
  // Read while the account is still there: the email to the person goes in their language.
  const locale = await noticeLocale(user.id);
  const providers = await revokeProviders(user.id, deps.env, deps.providerRevokers, {
    email: user.email,
    requestUrl: deps.requestUrl ?? null,
  });
  const removed = await purgeIdentity(user);
  await sendNotices(deps, prepared);
  // The person is told by email, after the response (src/lib/account-notices.ts).
  tellPerson({ env: deps.env, now: deps.now }, locale, [
    { kind: "deleted", to: user.email, email: user.email, by: how.by },
  ]);
  const summary = noticeSummary(prepared);
  const why = reason?.trim();
  await recordAudit(deps.audit, {
    action: IDENTITY_AUDIT_ACTIONS.userDeleted,
    actorEmail,
    target: user.email,
    detail: `${how.words} ${user.email} (id ${user.id}): ${removedDetail(removed)}${providerRevokeDetail(providers)}; ${noticeDetail(summary)}${why ? `; reason: ${why}` : ""}`,
    meta: deps.meta,
  });
  return { ok: true, userId: user.id, email: user.email, providers, ...removed, ...summary };
}

/**
 * users.delete: an admin deletes an identity that is already disabled (never ADMIN_EMAILS). Also
 * the entry point for a system caller (actorEmail null, with a reason), such as a provider's
 * account-deleted notice: disableUser first, then this.
 */
export async function deleteUserByAdmin(
  deps: LifecycleDeps,
  input: { userId: string; actorEmail: string | null; reason?: string | null },
): Promise<DeleteUserResult> {
  const user = await findUser(input.userId);
  const blocker = userDeleteBlocker({
    email: user.email,
    isAdmin: await isBootstrapStaff(user.email, deps.env),
    disabled: await isUserDisabled(user.id),
  });
  if (blocker) {
    throw new AdminError(400, blocker);
  }
  return deleteIdentity(
    deps,
    user,
    input.actorEmail,
    { words: "Deleted disabled Remy ID", by: "staff" },
    input.reason,
  );
}

/**
 * When this browser session signed in (ms), for account.delete's fresh-sign-in rule. The session
 * must belong to `userId`; a missing one counts as long ago. Read on the primary: Better Auth wrote
 * the session, maybe moments ago.
 */
export async function sessionSignedInAt(userId: string, sessionId: string): Promise<number> {
  const row = await db
    .select({ createdAt: sessionTable.createdAt })
    .from(sessionTable)
    .where(and(eq(sessionTable.id, sessionId), eq(sessionTable.userId, userId)))
    .get();
  return row ? row.createdAt.getTime() : 0;
}

/** users.list rows with their disabled state (users.ts stays unaware of this table). */
export async function withDisabledState<T extends { id: string }>(
  users: ReadonlyArray<T>,
): Promise<Array<T & { disabled: boolean; disabledAt: number | null }>> {
  const disabled = await disabledUsers(users.map((user) => user.id));
  return users.map((user) => ({
    ...user,
    disabled: disabled.has(user.id),
    disabledAt: disabled.get(user.id)?.disabledAt ?? null,
  }));
}

export const DELETE_CONFIRM_MISMATCH = "Type your email address exactly as shown to confirm.";
export const STALE_SIGN_IN_MESSAGE = `For your safety, sign in again before deleting your Remy ID: this device signed in more than ${FRESH_SIGN_IN_HOURS} hours ago.`;

/** Whether this device signed in within FRESH_SIGN_IN_HOURS (account.delete, disconnecting a method). */
export function isFreshSignIn(sessionCreatedAt: number, now: number = Date.now()): boolean {
  return now - sessionCreatedAt <= FRESH_SIGN_IN_HOURS * 60 * 60 * 1000;
}
export const LAST_STAFF_MESSAGE =
  "You are the only staff account, so you can't delete your Remy ID: another address in ADMIN_EMAILS must sign in first.";

/** Staff accounts (users whose email is in ADMIN_EMAILS) other than `userId`, on the primary. */
async function otherStaffAccounts(env: RemyIdEnv | undefined, userId: string): Promise<number> {
  const admins = await readAdminEmails(env);
  const [row] = await db
    .select({ n: count() })
    .from(userTable)
    // Addresses are stored lower-case, like readAdminEmails' list: user_email_unique answers it.
    .where(and(ne(userTable.id, userId), inJsonList(userTable.email, admins)));
  return Number(row?.n ?? 0);
}

/**
 * account.delete: the person deletes their own Remy ID. `confirm` must be their email address; the
 * session must have signed in within FRESH_SIGN_IN_HOURS; the last staff account is refused.
 * No disabled-first rule: this is the person's own decision.
 */
export async function deleteOwnIdentity(
  deps: LifecycleDeps,
  input: { userId: string; confirm: string; sessionCreatedAt: number },
): Promise<DeleteUserResult> {
  const user = await findUser(input.userId);
  if (input.confirm.trim().toLowerCase() !== user.email.toLowerCase()) {
    throw new AdminError(400, DELETE_CONFIRM_MISMATCH);
  }
  if (!isFreshSignIn(input.sessionCreatedAt, deps.now)) {
    throw new AdminError(403, STALE_SIGN_IN_MESSAGE);
  }
  if (
    (await isBootstrapStaff(user.email, deps.env)) &&
    (await otherStaffAccounts(deps.env, user.id)) === 0
  ) {
    throw new AdminError(400, LAST_STAFF_MESSAGE);
  }
  return deleteIdentity(deps, user, user.email, { words: "Deleted own Remy ID", by: "self" });
}

// ---------------------------------------------------------------------------------------------
// Gates (src/auth.ts)
// ---------------------------------------------------------------------------------------------

export interface IdentityGateDeps {
  env: RemyIdEnv | undefined;
}

/** Disabled and not staff (an ADMIN_EMAILS address always gets through: lockout protection). */
async function blockedIdentity(
  deps: IdentityGateDeps,
  userId: string,
  email: string | null,
): Promise<boolean> {
  if (await isBootstrapStaff(email, deps.env)) {
    return false;
  }
  return isUserDisabled(userId);
}

/**
 * databaseHooks.session.create.before: every sign-in (email code, Google, Apple) creates a
 * session, so refusing it here refuses all of them. Throws the account_disabled error: JSON for the
 * email-code fetch, /sign-in?error=account_disabled after Google or Apple.
 */
export async function refuseDisabledSession(
  userId: string,
  deps: IdentityGateDeps & { headers?: Headers | null },
): Promise<void> {
  // On the primary: Better Auth may have created the user moments ago, in this same sign-in.
  const user = await db
    .select({ email: userTable.email })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .get();
  const email = user?.email.toLowerCase() ?? null;
  if (!(await blockedIdentity(deps, userId, email))) {
    return;
  }
  await logAudit({
    action: IDENTITY_AUDIT_ACTIONS.signInBlocked,
    actorEmail: email,
    target: "sign-in",
    detail: "Refused sign-in: this Remy ID is disabled",
    meta: extractRequestMeta(deps.headers ?? null),
  });
  throw new APIError("FORBIDDEN", {
    code: ACCOUNT_DISABLED_CODE,
    message: ACCOUNT_DISABLED_MESSAGE,
  });
}

async function auditDenied(
  ctx: GenericEndpointContext,
  deps: IdentityGateDeps,
  email: string | null,
  clientId: string,
  detail: string,
): Promise<void> {
  await logAudit({
    action: STAFF_ONLY_DENIED_ACTION,
    actorEmail: email,
    target: clientId,
    detail,
    meta: extractRequestMeta(ctx.headers ?? null),
  });
}

/** /oauth2/authorize: a disabled person's session (only a race can leave one) gets no code. */
async function authorizeGate(
  ctx: GenericEndpointContext,
  deps: IdentityGateDeps,
): Promise<FetchRedirect | undefined> {
  const clientId = (
    stringField(ctx.query, "client_id") ?? stringField(ctx.body, "client_id")
  )?.trim();
  if (!clientId) {
    return undefined;
  }
  const session = ctx.context.session ?? (await getSessionFromCtx(ctx));
  if (!session) {
    return undefined;
  }
  const email = session.user.email.toLowerCase();
  if (!(await blockedIdentity(deps, session.user.id, email))) {
    return undefined;
  }
  await auditDenied(ctx, deps, email, clientId, "Blocked authorization: this Remy ID is disabled");
  const redirectUri = stringField(ctx.query, "redirect_uri");
  if (!redirectUri || !(await isRegisteredRedirectUri(ctx, clientId, redirectUri))) {
    throw new APIError("FORBIDDEN", {
      error: "access_denied",
      error_description: ACCOUNT_DISABLED_MESSAGE,
      message: ACCOUNT_DISABLED_MESSAGE,
    });
  }
  const url = accessDeniedUrl(
    redirectUri,
    stringField(ctx.query, "state"),
    ctx.context.baseURL,
    ACCOUNT_DISABLED_MESSAGE,
  );
  if (wantsJson(ctx)) {
    return { redirect: true, url };
  }
  throw ctx.redirect(url);
}

/**
 * /oauth2/token (authorization_code and refresh_token grants): refuses a disabled person's code or
 * refresh token with invalid_grant, and otherwise remembers that this app knows the person, so it
 * is told if they are disabled or deleted later.
 */
async function tokenGate(ctx: GenericEndpointContext, deps: IdentityGateDeps): Promise<void> {
  const owner = await grantOwner(ctx);
  if (!owner) {
    return;
  }
  const email = await grantOwnerEmail(ctx, owner.userId);
  if (await blockedIdentity(deps, owner.userId, email)) {
    await auditDenied(
      ctx,
      deps,
      email,
      owner.clientId,
      owner.grant === "refresh_token"
        ? "Refused to refresh tokens: this Remy ID is disabled"
        : "Refused to redeem an authorization code: this Remy ID is disabled",
    );
    throw new APIError("BAD_REQUEST", {
      error: "invalid_grant",
      error_description: ACCOUNT_DISABLED_MESSAGE,
    });
  }
  try {
    await recordClientUse(owner.userId, owner.clientId);
  } catch (error) {
    // Never block a token over this: the tokens themselves also mark the app as knowing them.
    logger.error("remy-id: could not record app use", { clientId: owner.clientId, error });
  }
}

/**
 * The disabled-identity gate, run in hooks.before for /oauth2/authorize and /oauth2/token before
 * the staff-only gate. Same contract as enforceStaffOnlyClients.
 */
export async function enforceIdentityGate(
  ctx: GenericEndpointContext,
  deps: IdentityGateDeps,
): Promise<FetchRedirect | undefined> {
  if (ctx.path === "/oauth2/authorize") {
    return authorizeGate(ctx, deps);
  }
  if (ctx.path === "/oauth2/token") {
    await tokenGate(ctx, deps);
  }
  return undefined;
}
