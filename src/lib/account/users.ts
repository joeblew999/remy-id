// Users & sessions logic for oRPC (src/app/routers/users.ts), on Void's `db` (plans/typed-data.md):
// Better Auth's tables from @auth-schema.
// The list is keyset pages (src/lib/keyset.ts, src/contract/paging.ts), newest first; its counts stop
// at COUNT_CAP (cappedCount), and its search goes through an index, so a page costs the same at a
// million users.
import {
  oauthAccessTokenTable,
  oauthRefreshTokenTable,
  sessionTable,
  userTable,
} from "@auth-schema";
import { staffMember } from "@schema";
import { and, count, db, eq, gt, gte, isNull, lt, max, or, sql } from "void/db";
import type { SQL, SQLWrapper } from "void/db";
import type { RevokeSessionsResult, UserList } from "../../contract/admin";
import { AdminError, readAdminEmails } from "../admin/admin";
import type { RemyIdEnv } from "../admin/admin";
import { AUDIT_ACTIONS } from "../admin/admin-catalog";
import { recordAudit } from "../admin/audit";
import type { AuditNote, RequestMeta } from "../admin/audit";
import { cappedCount, keyset, pageLimit } from "../shared/keyset";
import { placeLabel } from "../shared/place";
import { isTestAddress } from "../auth/sign-in-hints";

export interface ListUsersOptions {
  search?: string | null;
  cursor?: string | null;
  limit?: number | null;
}

/** Newest first; users created in the same millisecond in id order (index user_createdAt_idx). */
const USER_ORDER = keyset<{ createdAt: Date; id: string }>("users", [
  { key: userTable.createdAt, order: "desc", kind: "date", of: (user) => user.createdAt },
  { key: userTable.id, order: "asc", kind: "string", of: (user) => user.id },
]);

/** Sorts after every character, so `[prefix, prefix + PREFIX_END)` is "starts with prefix". */
const PREFIX_END = "\u{10FFFF}";

/**
 * `expression IN` a list, bound as ONE JSON parameter however long the list is: D1 allows 100
 * bound parameters per query and a page holds up to PAGE_MAX_LIMIT users.
 */
function inJsonList(expression: SQLWrapper, values: ReadonlyArray<string>): SQL {
  return sql`${expression} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

/** A search's order: by address (user_email_unique), so a page of matches is one index range. */
const USER_SEARCH_ORDER = keyset<{ email: string }>("users-search", [
  { key: userTable.email, order: "asc", kind: "string", of: (user) => user.email },
]);

/**
 * The users whose address starts with the search (any case: Better Auth and Remy ID store
 * addresses lower-case), which includes the exact address: a range of user_email_unique, never a
 * scan of every user.
 */
export function emailStartsWith(raw: string): SQL | undefined {
  const prefix = raw.trim().toLowerCase();
  return and(gte(userTable.email, prefix), lt(userTable.email, `${prefix}${PREFIX_END}`));
}

const USER_COLUMNS = {
  id: userTable.id,
  name: userTable.name,
  email: userTable.email,
  emailVerified: userTable.emailVerified,
  createdAt: userTable.createdAt,
};

/**
 * One page of users with active-session and app-token counts, plus counts that stop at COUNT_CAP.
 * Newest first; a search is an exact id (that one user: ids are long and random, no address starts
 * with one) or the start of an address, in address order, so every page reads one index range.
 * A bad cursor throws AdminError 400.
 */
export async function listUsers(
  env: RemyIdEnv | undefined,
  opts: ListUsersOptions = {},
): Promise<UserList> {
  const limit = pageLimit(opts.limit);
  const q = opts.search?.trim() ?? "";
  const byEmail = q ? emailStartsWith(q) : undefined;
  const after = q ? USER_SEARCH_ORDER.after(opts.cursor) : USER_ORDER.after(opts.cursor);
  const orderBy = q ? USER_SEARCH_ORDER.orderBy : USER_ORDER.orderBy;
  const now = new Date();
  const adminEmails = await readAdminEmails(env);

  const [[totalUsers], [adminUsers], [activeSessions], [searched], byId, rows] = await db.batch([
    cappedCount(userTable),
    // Exact: one index lookup per staff address (ADMIN_EMAILS and staff_member, at most
    // STAFF_ADDED_MAX rows; addresses are stored lower-case).
    db
      .select({ n: count() })
      .from(userTable)
      .where(
        or(
          inJsonList(userTable.email, adminEmails),
          sql`${userTable.email} IN (SELECT ${staffMember.email} FROM ${staffMember})`,
        ),
      ),
    cappedCount(sessionTable, gt(sessionTable.expiresAt, now)),
    // Without a search every user matches: `WHERE 0` reads nothing and totalUsers is used.
    cappedCount(userTable, byEmail ?? sql`0`),
    // The exact id, looked up on a search's first page only (the primary key).
    db
      .select(USER_COLUMNS)
      .from(userTable)
      .where(q && !opts.cursor ? eq(userTable.id, q) : sql`0`)
      .limit(1),
    db
      .select(USER_COLUMNS)
      .from(userTable)
      .where(and(byEmail, after))
      .orderBy(...orderBy)
      .limit(limit + 1),
  ]);
  const [idMatch] = byId;

  const page = idMatch
    ? { items: [idMatch], nextCursor: null }
    : q
      ? USER_SEARCH_ORDER.page(rows, limit)
      : USER_ORDER.page(rows, limit);
  const ids = page.items.map((u) => u.id);
  const liveToken = (table: typeof oauthAccessTokenTable | typeof oauthRefreshTokenTable) =>
    db
      .select({ userId: table.userId, n: count() })
      .from(table)
      .where(and(gt(table.expiresAt, now), isNull(table.revoked), inJsonList(table.userId, ids)))
      .groupBy(table.userId);
  const emails = page.items.map((u) => u.email.toLowerCase());
  const [sessions, accessTokens, refreshTokens, addedStaff] = await db.batch([
    db
      .select({
        userId: sessionTable.userId,
        activeSessions: count(),
        lastSessionAt: max(sessionTable.updatedAt),
        // SQLite fills bare columns beside a single MAX() from the row holding that maximum, so
        // the place is the most recently active session's.
        city: sessionTable.city,
        region: sessionTable.region,
        country: sessionTable.country,
        network: sessionTable.network,
      })
      .from(sessionTable)
      .where(and(gt(sessionTable.expiresAt, now), inJsonList(sessionTable.userId, ids)))
      .groupBy(sessionTable.userId),
    liveToken(oauthAccessTokenTable),
    liveToken(oauthRefreshTokenTable),
    // Staff added in /admin/users among this page (the primary key answers each address).
    db
      .select({ email: staffMember.email })
      .from(staffMember)
      .where(inJsonList(staffMember.email, emails)),
  ]);

  const sessionMap = new Map(sessions.map((s) => [s.userId, s]));
  const tokenMap = new Map<string, number>();
  for (const t of [...accessTokens, ...refreshTokens]) {
    if (t.userId) {
      tokenMap.set(t.userId, (tokenMap.get(t.userId) ?? 0) + t.n);
    }
  }
  const adminSet = new Set(adminEmails);
  const addedSet = new Set(addedStaff.map((s) => s.email));

  return {
    items: page.items.map((u) => {
      const sess = sessionMap.get(u.id);
      const isAdmin = adminSet.has(u.email.toLowerCase());
      return {
        id: u.id,
        name: u.name.trim() || u.email,
        email: u.email,
        emailVerified: u.emailVerified,
        isAdmin,
        staff: isAdmin || addedSet.has(u.email.toLowerCase()),
        testIdentity: !isAdmin && isTestAddress(u.email),
        activeSessions: sess?.activeSessions ?? 0,
        appTokens: tokenMap.get(u.id) ?? 0,
        lastSessionAt: sess?.lastSessionAt ? sess.lastSessionAt.getTime() : null,
        lastSessionPlace: placeLabel(sess),
        createdAt: u.createdAt.getTime(),
      };
    }),
    nextCursor: page.nextCursor,
    matched: idMatch ? 1 : ((q ? searched?.n : totalUsers?.n) ?? 0),
    summary: {
      totalUsers: totalUsers?.n ?? 0,
      adminUsers: adminUsers?.n ?? 0,
      activeSessions: activeSessions?.n ?? 0,
    },
  };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * Signs one user out everywhere (plans/alignment.md D5): deletes their Better Auth sessions AND the
 * OAuth access/refresh tokens their apps hold, so no app can keep using or refresh a token.
 * Consents are kept (the next sign-in to an app does not ask again). JWT access tokens already
 * handed out are stateless and stay valid until they expire (1 hour by default).
 */
export async function revokeUserSessions(
  userId: string,
  actorEmail: string | null,
  meta: RequestMeta,
  note?: AuditNote,
): Promise<RevokeSessionsResult> {
  const targetUser = await db
    .select({ id: userTable.id, email: userTable.email })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .get();
  if (!targetUser) {
    throw new AdminError(404, "User not found");
  }

  // One batch (all or nothing). Access tokens first: deleting a refresh token cascades to its
  // access tokens and would hide them from the count.
  const [accessTokens, refreshTokens, sessions] = await db.batch([
    db
      .delete(oauthAccessTokenTable)
      .where(eq(oauthAccessTokenTable.userId, targetUser.id))
      .returning({ id: oauthAccessTokenTable.id }),
    db
      .delete(oauthRefreshTokenTable)
      .where(eq(oauthRefreshTokenTable.userId, targetUser.id))
      .returning({ id: oauthRefreshTokenTable.id }),
    db
      .delete(sessionTable)
      .where(eq(sessionTable.userId, targetUser.id))
      .returning({ id: sessionTable.id }),
  ]);
  await recordAudit(note, {
    action: AUDIT_ACTIONS.userSessionsRevoked,
    actorEmail,
    target: targetUser.email,
    detail: `Revoked ${plural(sessions.length, "session")}, ${plural(accessTokens.length, "access token")} and ${plural(refreshTokens.length, "refresh token")} for ${targetUser.email}`,
    meta,
  });
  return {
    ok: true,
    userId: targetUser.id,
    sessions: sessions.length,
    accessTokens: accessTokens.length,
    refreshTokens: refreshTokens.length,
  };
}
