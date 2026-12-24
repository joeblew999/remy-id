// Users & sessions logic shared by REST (src/routes/api/users.ts) and oRPC (src/app/routers/users.ts),
// on Void's `db` (plans/typed-data.md): Better Auth's tables from @auth-schema.
// Counts and search run in SQL over the whole table (plans/alignment.md D7): no row cap, so
// `summary` and `matched` are exact at any size; only the returned page is limited.
import {
  oauthAccessTokenTable,
  oauthRefreshTokenTable,
  sessionTable,
  userTable,
} from "@auth-schema";
import { and, count, db, desc, eq, gt, isNull, max, or, sql } from "void/db";
import type { SQL, SQLWrapper } from "void/db";
import type { RevokeSessionsResult, UserList } from "../contract/admin";
import { AdminError, readAdminEmails } from "./admin";
import type { RemyIdEnv } from "./admin";
import { AUDIT_ACTIONS, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT } from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import { placeLabel } from "./place";
import { isTestAddress } from "./sign-in-hints";

export interface ListUsersOptions {
  search?: string | null;
  limit?: number | null;
}

/** Clamp a requested page size to 1..LIST_MAX_LIMIT (non-numbers fall back to the default). */
export function clampLimit(raw: number | null | undefined): number {
  const n = Number(raw ?? LIST_DEFAULT_LIMIT) || LIST_DEFAULT_LIMIT;
  return Math.min(Math.max(1, n), LIST_MAX_LIMIT);
}

/**
 * `expression IN` a list, bound as ONE JSON parameter however long the list is: D1 allows 100
 * bound parameters per query and a page holds up to LIST_MAX_LIMIT users.
 */
function inJsonList(expression: SQLWrapper, values: ReadonlyArray<string>): SQL {
  return sql`${expression} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

/** Case-insensitive substring match on email, name or id. */
function userSearch(q: string): SQL | undefined {
  return or(
    sql`instr(lower(${userTable.email}), ${q}) > 0`,
    sql`instr(lower(coalesce(${userTable.name}, '')), ${q}) > 0`,
    sql`instr(lower(${userTable.id}), ${q}) > 0`,
  );
}

/** Users (newest first) with active-session and app-token counts, plus exact totals. */
export async function listUsers(
  env: RemyIdEnv | undefined,
  opts: ListUsersOptions = {},
): Promise<UserList> {
  const q = opts.search?.trim().toLowerCase() ?? "";
  const limit = clampLimit(opts.limit);
  const now = new Date();
  const adminEmails = await readAdminEmails(env);
  const where = q ? userSearch(q) : undefined;

  const [[totalUsers], [adminUsers], [activeSessions], [matched], rows] = await db.batch([
    db.select({ n: count() }).from(userTable),
    db
      .select({ n: count() })
      .from(userTable)
      .where(inJsonList(sql`lower(${userTable.email})`, adminEmails)),
    db.select({ n: count() }).from(sessionTable).where(gt(sessionTable.expiresAt, now)),
    db.select({ n: count() }).from(userTable).where(where),
    db
      .select({
        id: userTable.id,
        name: userTable.name,
        email: userTable.email,
        emailVerified: userTable.emailVerified,
        createdAt: userTable.createdAt,
      })
      .from(userTable)
      .where(where)
      .orderBy(desc(userTable.createdAt))
      .limit(limit),
  ]);

  const ids = rows.map((u) => u.id);
  const liveToken = (table: typeof oauthAccessTokenTable | typeof oauthRefreshTokenTable) =>
    db
      .select({ userId: table.userId, n: count() })
      .from(table)
      .where(and(gt(table.expiresAt, now), isNull(table.revoked), inJsonList(table.userId, ids)))
      .groupBy(table.userId);
  const [sessions, accessTokens, refreshTokens] = await db.batch([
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
  ]);

  const sessionMap = new Map(sessions.map((s) => [s.userId, s]));
  const tokenMap = new Map<string, number>();
  for (const t of [...accessTokens, ...refreshTokens]) {
    if (t.userId) {
      tokenMap.set(t.userId, (tokenMap.get(t.userId) ?? 0) + t.n);
    }
  }
  const adminSet = new Set(adminEmails);

  return {
    users: rows.map((u) => {
      const sess = sessionMap.get(u.id);
      const isAdmin = adminSet.has(u.email.toLowerCase());
      return {
        id: u.id,
        name: u.name.trim() || u.email,
        email: u.email,
        emailVerified: u.emailVerified,
        isAdmin,
        testIdentity: !isAdmin && isTestAddress(u.email),
        activeSessions: sess?.activeSessions ?? 0,
        appTokens: tokenMap.get(u.id) ?? 0,
        lastSessionAt: sess?.lastSessionAt ? sess.lastSessionAt.getTime() : null,
        lastSessionPlace: placeLabel(sess),
        createdAt: u.createdAt.getTime(),
      };
    }),
    matched: matched?.n ?? 0,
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
  await logAudit({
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
