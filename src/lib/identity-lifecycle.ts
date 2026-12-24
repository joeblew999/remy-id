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
import type { GenericEndpointContext } from "better-auth";
import { APIError, getSessionFromCtx } from "better-auth/api";
import { AdminError, isAdminEmail, readAdminEmails } from "./admin";
import { AUDIT_ACTIONS, userDeleteBlockerText, userDisableBlockerText } from "./admin-catalog";
import type { D1DatabaseLike, RemyIdEnv } from "./admin";
import { extractRequestMeta, logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import {
  appsThatKnow,
  deliverSecurityEvents,
  ensureSecurityEventTables,
  noticeSummary,
  prepareNotices,
  queueNotices,
  recordClientUse,
} from "./security-events";
import type {
  AppRef,
  FetchLike,
  NoticeSummary,
  PreparedNotices,
  SetSigner,
} from "./security-events";
import type { SecurityEventType } from "./security-event-types";
import {
  STAFF_ONLY_DENIED_ACTION,
  accessDeniedUrl,
  grantOwner,
  isRegisteredRedirectUri,
  stringField,
  wantsJson,
} from "./staff-gate";
import type { FetchRedirect } from "./staff-gate";
import { providerRevokeDetail, revokeProviders } from "./provider-revokers";
import type { ProviderRevokeOutcome, ProviderRevoker } from "./provider-revokers";
import { forgetRelayState } from "./apple-relay";
import { revokeUserSessions } from "./users";

/** Error code a refused sign-in carries (Google/Apple: /sign-in?error=account_disabled). */
export const ACCOUNT_DISABLED_CODE = "account_disabled";
export const ACCOUNT_DISABLED_MESSAGE =
  "This Remy ID is disabled, so it can't sign in to Remy apps. If you think this is a mistake, contact the Remy team.";

/**
 * Whether a sign-in's result is refuseDisabledSession's refusal: an APIError whose body carries
 * ACCOUNT_DISABLED_CODE, or (Google, Apple) a redirect to /sign-in?error=account_disabled. It is
 * already audited as auth.sign_in_blocked, so src/auth.ts doesn't log a second failure.
 */
export function isAccountDisabledRefusal(returned: unknown, redirectLocation = ""): boolean {
  if (redirectLocation.includes(`error=${ACCOUNT_DISABLED_CODE}`)) {
    return true;
  }
  const body: unknown =
    typeof returned === "object" && returned !== null && "body" in returned ? returned.body : null;
  return (
    typeof body === "object" &&
    body !== null &&
    "code" in body &&
    body.code === ACCOUNT_DISABLED_CODE
  );
}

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

const CREATE_DISABLED_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS disabled_user (
  userId TEXT PRIMARY KEY NOT NULL,
  disabledAt INTEGER NOT NULL,
  disabledBy TEXT,
  reason TEXT
)`;

let ensured = false;

async function ensureDisabledTable(db: D1DatabaseLike): Promise<void> {
  if (ensured) {
    return;
  }
  await db.prepare(CREATE_DISABLED_TABLE_SQL).all();
  ensured = true;
}

/** Tests only: a fresh database needs the table created again. */
export function resetIdentityTablesForTests(): void {
  ensured = false;
}

export interface DisabledInfo {
  disabledAt: number;
  disabledBy: string | null;
  reason: string | null;
}

/** Whether the identity is disabled. A failed read throws: callers on the sign-in path fail closed. */
export async function isUserDisabled(db: D1DatabaseLike, userId: string): Promise<boolean> {
  await ensureDisabledTable(db);
  const row = await db
    .prepare("SELECT userId FROM disabled_user WHERE userId = ?")
    .bind(userId)
    .first<{ userId: string }>();
  return row !== null;
}

/** Disabled state for a page of users (users.list). */
export async function disabledUsers(
  db: D1DatabaseLike,
  userIds: ReadonlyArray<string>,
): Promise<Map<string, DisabledInfo>> {
  await ensureDisabledTable(db);
  if (userIds.length === 0) {
    return new Map();
  }
  const res = await db
    .prepare(
      `SELECT userId, disabledAt, disabledBy, reason FROM disabled_user
       WHERE userId IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(userIds))
    .all<{
      userId: string;
      disabledAt: number;
      disabledBy: string | null;
      reason: string | null;
    }>();
  return new Map(
    (res.results ?? []).map((row) => [
      row.userId,
      {
        disabledAt: Number(row.disabledAt),
        disabledBy: row.disabledBy ?? null,
        reason: row.reason ?? null,
      },
    ]),
  );
}

/** How many identities are disabled (users.list summary). */
export async function countDisabledUsers(db: D1DatabaseLike): Promise<number> {
  await ensureDisabledTable(db);
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM disabled_user WHERE userId IN (SELECT id FROM user)")
    .bind()
    .first<{ n: number | null }>();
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
  db: D1DatabaseLike;
  env: RemyIdEnv | undefined;
  /** Remy ID's SET signer (setSignerFromAuth); only called when at least one app will be told. */
  signer: () => Promise<SetSigner>;
  /** Runs the first delivery attempt after the response (waitUntil); tests can await it. */
  defer: (work: Promise<unknown>) => void;
  fetch?: FetchLike;
  meta: RequestMeta;
  now?: number;
  /** Sign-in providers to revoke on delete (default: PROVIDER_REVOKERS; tests pass their own). */
  providerRevokers?: ReadonlyArray<ProviderRevoker>;
  /** The request's URL: a local Remy ID may stand in fake providers (src/lib/dev-providers.ts). */
  requestUrl?: string | null;
}

export interface UserRow {
  id: string;
  email: string;
}

export async function findUser(db: D1DatabaseLike, userId: string): Promise<UserRow> {
  const user = await db
    .prepare("SELECT id, email FROM user WHERE id = ?")
    .bind(userId)
    .first<UserRow>();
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
  const apps = await appsThatKnow(deps.db, user.id);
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
  const ids = await queueNotices(deps.db, prepared, deps.now);
  if (ids.length > 0) {
    deps.defer(deliverSecurityEvents(deps.db, { ids, fetch: deps.fetch, now: deps.now }));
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
 * and audits user.disabled.
 */
export async function disableUser(
  deps: LifecycleDeps,
  input: { userId: string; reason?: string | null; actorEmail: string | null },
): Promise<DisableUserResult> {
  const { db } = deps;
  const user = await findUser(db, input.userId);
  const blocker = userDisableBlocker({
    email: user.email,
    isAdmin: await isAdminEmail(user.email, deps.env),
    disabled: await isUserDisabled(db, user.id),
  });
  if (blocker) {
    throw new AdminError(400, blocker);
  }
  const prepared = await planNotices(deps, user, "account-disabled");
  const disabledAt = deps.now ?? Date.now();
  const reason = input.reason?.trim() || null;
  await db
    .prepare(
      "INSERT INTO disabled_user (userId, disabledAt, disabledBy, reason) VALUES (?, ?, ?, ?)",
    )
    .bind(user.id, disabledAt, input.actorEmail, reason)
    .run();
  const revoked = await revokeUserSessions(db, user.id, input.actorEmail, deps.meta);
  await sendNotices(deps, prepared);
  const summary = noticeSummary(prepared);
  await logAudit(db, {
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
  const { db } = deps;
  const user = await findUser(db, input.userId);
  if (!(await isUserDisabled(db, user.id))) {
    throw new AdminError(400, `${user.email} is not disabled.`);
  }
  const prepared = await planNotices(deps, user, "account-enabled");
  await db.prepare("DELETE FROM disabled_user WHERE userId = ?").bind(user.id).run();
  await sendNotices(deps, prepared);
  const summary = noticeSummary(prepared);
  await logAudit(db, {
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

async function deleteCounting(db: D1DatabaseLike, sql: string, ...values: Array<unknown>) {
  const res = await db
    .prepare(sql)
    .bind(...values)
    .all<{ id: string }>();
  return res.results?.length ?? 0;
}

/**
 * Deletes the identity and everything that hangs off it, children first and the user row last, so
 * a failure part-way leaves an identity to delete again. Apps it registered are kept (their
 * oauthClient.userId is cleared: the foreign key would otherwise delete them with the user).
 */
export async function purgeIdentity(db: D1DatabaseLike, user: UserRow): Promise<PurgedRows> {
  await ensureSecurityEventTables(db);
  await ensureDisabledTable(db);
  // Access tokens before refresh tokens: deleting a refresh token cascades to its access tokens.
  const accessTokens = await deleteCounting(
    db,
    "DELETE FROM oauthAccessToken WHERE userId = ? RETURNING id",
    user.id,
  );
  const refreshTokens = await deleteCounting(
    db,
    "DELETE FROM oauthRefreshToken WHERE userId = ? RETURNING id",
    user.id,
  );
  const consents = await deleteCounting(
    db,
    "DELETE FROM oauthConsent WHERE userId = ? RETURNING id",
    user.id,
  );
  const sessions = await deleteCounting(
    db,
    "DELETE FROM session WHERE userId = ? RETURNING id",
    user.id,
  );
  const accounts = await deleteCounting(
    db,
    "DELETE FROM account WHERE userId = ? RETURNING id",
    user.id,
  );
  // Unused email codes (Better Auth's emailOTP: "<type>-otp-<email>") and unredeemed authorization
  // codes issued to this person.
  const email = user.email.toLowerCase();
  await db
    .prepare(
      `DELETE FROM verification
       WHERE identifier IN (?1, ?2, ?3, ?4)
          OR (json_valid(value) AND json_extract(value, '$.userId') = ?5)`,
    )
    .bind(
      `sign-in-otp-${email}`,
      `email-verification-otp-${email}`,
      `forget-password-otp-${email}`,
      `change-email-otp-${email}`,
      user.id,
    )
    .run();
  await db.prepare("DELETE FROM user_client_link WHERE userId = ?").bind(user.id).run();
  await db.prepare("DELETE FROM disabled_user WHERE userId = ?").bind(user.id).run();
  // The per-app Apple refresh tokens (src/lib/token-exchange.ts): revoked (or queued for a retry,
  // src/lib/provider-revocations.ts) before this runs.
  await db.prepare("DELETE FROM apple_grant WHERE userId = ?").bind(user.id).run();
  await forgetRelayState(db, user.id);
  await db.prepare("UPDATE oauthClient SET userId = NULL WHERE userId = ?").bind(user.id).run();
  await db.prepare("DELETE FROM user WHERE id = ?").bind(user.id).run();
  return { sessions, accounts, accessTokens, refreshTokens, consents };
}

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function removedDetail(rows: PurgedRows): string {
  return `removed ${count(rows.sessions, "session")}, ${count(rows.accounts, "linked sign-in")}, ${count(rows.accessTokens, "access token")}, ${count(rows.refreshTokens, "refresh token")} and ${count(rows.consents, "consent")}`;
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
  how: string,
  reason?: string | null,
): Promise<DeleteUserResult> {
  const prepared = await planNotices(deps, user, "account-purged");
  const providers = await revokeProviders(deps.db, user.id, deps.env, deps.providerRevokers, {
    email: user.email,
    requestUrl: deps.requestUrl ?? null,
  });
  const removed = await purgeIdentity(deps.db, user);
  await sendNotices(deps, prepared);
  const summary = noticeSummary(prepared);
  const why = reason?.trim();
  await logAudit(deps.db, {
    action: IDENTITY_AUDIT_ACTIONS.userDeleted,
    actorEmail,
    target: user.email,
    detail: `${how} ${user.email} (id ${user.id}): ${removedDetail(removed)}${providerRevokeDetail(providers)}; ${noticeDetail(summary)}${why ? `; reason: ${why}` : ""}`,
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
  const user = await findUser(deps.db, input.userId);
  const blocker = userDeleteBlocker({
    email: user.email,
    isAdmin: await isAdminEmail(user.email, deps.env),
    disabled: await isUserDisabled(deps.db, user.id),
  });
  if (blocker) {
    throw new AdminError(400, blocker);
  }
  return deleteIdentity(deps, user, input.actorEmail, "Deleted disabled Remy ID", input.reason);
}

/**
 * When this browser session signed in (ms), for account.delete's fresh-sign-in rule. The session
 * must belong to `userId`; a missing one counts as long ago.
 */
export async function sessionSignedInAt(
  db: D1DatabaseLike,
  userId: string,
  sessionId: string,
): Promise<number> {
  const row = await db
    .prepare("SELECT createdAt FROM session WHERE id = ? AND userId = ?")
    .bind(sessionId, userId)
    .first<{ createdAt: number | null }>();
  return Number(row?.createdAt ?? 0);
}

/** users.list rows with their disabled state (users.ts stays unaware of this table). */
export async function withDisabledState<T extends { id: string }>(
  db: D1DatabaseLike,
  users: ReadonlyArray<T>,
): Promise<Array<T & { disabled: boolean; disabledAt: number | null }>> {
  const disabled = await disabledUsers(
    db,
    users.map((user) => user.id),
  );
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

/** Staff accounts (users whose email is in ADMIN_EMAILS) other than `userId`. */
async function otherStaffAccounts(
  db: D1DatabaseLike,
  env: RemyIdEnv | undefined,
  userId: string,
): Promise<number> {
  const admins = await readAdminEmails(env);
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM user WHERE id != ? AND lower(email) IN (SELECT value FROM json_each(?))",
    )
    .bind(userId, JSON.stringify(admins))
    .first<{ n: number | null }>();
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
  const user = await findUser(deps.db, input.userId);
  if (input.confirm.trim().toLowerCase() !== user.email.toLowerCase()) {
    throw new AdminError(400, DELETE_CONFIRM_MISMATCH);
  }
  if (!isFreshSignIn(input.sessionCreatedAt, deps.now)) {
    throw new AdminError(403, STALE_SIGN_IN_MESSAGE);
  }
  if (
    (await isAdminEmail(user.email, deps.env)) &&
    (await otherStaffAccounts(deps.db, deps.env, user.id)) === 0
  ) {
    throw new AdminError(400, LAST_STAFF_MESSAGE);
  }
  return deleteIdentity(deps, user, user.email, "Deleted own Remy ID");
}

// ---------------------------------------------------------------------------------------------
// Gates (src/auth.ts)
// ---------------------------------------------------------------------------------------------

export interface IdentityGateDeps {
  db: D1DatabaseLike | undefined;
  env: RemyIdEnv | undefined;
}

/** Disabled and not staff (an ADMIN_EMAILS address always gets through: lockout protection). */
async function blockedIdentity(
  deps: IdentityGateDeps,
  userId: string,
  email: string | null,
): Promise<boolean> {
  if (!deps.db || (await isAdminEmail(email, deps.env))) {
    return false;
  }
  return isUserDisabled(deps.db, userId);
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
  if (!deps.db) {
    return;
  }
  const user = await deps.db
    .prepare("SELECT email FROM user WHERE id = ?")
    .bind(userId)
    .first<{ email: string }>();
  const email = user?.email.toLowerCase() ?? null;
  if (!(await blockedIdentity(deps, userId, email))) {
    return;
  }
  await logAudit(deps.db, {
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
  await logAudit(deps.db, {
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
  if (!clientId || !deps.db) {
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
  if (!deps.db) {
    return;
  }
  const owner = await grantOwner(ctx);
  if (!owner) {
    return;
  }
  const user = await ctx.context.internalAdapter.findUserById(owner.userId);
  const email = user?.email.toLowerCase() ?? null;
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
    await recordClientUse(deps.db, owner.userId, owner.clientId);
  } catch (error) {
    // Never block a token over this: the tokens themselves also mark the app as knowing them.
    // oxlint-disable-next-line no-console
    console.error("remy-id: could not record app use", error);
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
