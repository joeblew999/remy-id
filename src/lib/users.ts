// Users & sessions logic shared by REST (src/routes/api/users.ts) and oRPC (src/app/routers/users.ts).
// Counts and search run in SQL over the whole table (plans/alignment.md D7): no row cap, so
// `summary` and `matched` are exact at any size; only the returned page is limited.
import type { RevokeSessionsResult, UserList } from "../contract/admin";
import { AdminError, readAdminEmails } from "./admin";
import type { D1DatabaseLike, RemyIdEnv } from "./admin";
import { AUDIT_ACTIONS, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT } from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import { placeLabel } from "./place";
import { isTestAddress } from "./sign-in-hints";

interface UserRow {
  id: string;
  name: string | null;
  email: string;
  emailVerified: number | boolean;
  createdAt: number | string;
}

interface SessionCountRow {
  userId: string;
  activeSessions: number;
  lastSessionAt: number | string | null;
  /** Place columns of the most recently active session (see the query). */
  city: string | null;
  region: string | null;
  country: string | null;
  network: string | null;
}

interface TokenCountRow {
  userId: string;
  appTokens: number;
}

export interface ListUsersOptions {
  search?: string | null;
  limit?: number | null;
}

/** Clamp a requested page size to 1..LIST_MAX_LIMIT (non-numbers fall back to the default). */
export function clampLimit(raw: number | null | undefined): number {
  const n = Number(raw ?? LIST_DEFAULT_LIMIT) || LIST_DEFAULT_LIMIT;
  return Math.min(Math.max(1, n), LIST_MAX_LIMIT);
}

async function count(db: D1DatabaseLike, sql: string, ...values: Array<unknown>): Promise<number> {
  const row = await db
    .prepare(sql)
    .bind(...values)
    .first<{ n: number | string | null }>();
  return Number(row?.n ?? 0);
}

/** Case-insensitive substring match on email, name or id (same fields as before, now in SQL). */
const USER_SEARCH_SQL =
  "(instr(lower(email), ?1) > 0 OR instr(lower(coalesce(name, '')), ?1) > 0 OR instr(lower(id), ?1) > 0)";

/** Users (newest first) with active-session and app-token counts, plus exact totals. */
export async function listUsers(
  db: D1DatabaseLike,
  env: RemyIdEnv | undefined,
  opts: ListUsersOptions = {},
): Promise<UserList> {
  const q = opts.search?.trim().toLowerCase() ?? "";
  const limit = clampLimit(opts.limit);
  const now = Date.now();
  const adminEmails = await readAdminEmails(env);
  const where = q ? `WHERE ${USER_SEARCH_SQL}` : "";
  const searchArgs = q ? [q] : [];

  const [totalUsers, adminUsers, activeSessions, matched, usersRes] = await Promise.all([
    count(db, "SELECT COUNT(*) AS n FROM user"),
    count(
      db,
      "SELECT COUNT(*) AS n FROM user WHERE lower(email) IN (SELECT value FROM json_each(?))",
      JSON.stringify(adminEmails),
    ),
    count(db, "SELECT COUNT(*) AS n FROM session WHERE expiresAt > ?", now),
    count(db, `SELECT COUNT(*) AS n FROM user ${where}`, ...searchArgs),
    db
      .prepare(
        `SELECT id, name, email, emailVerified, createdAt FROM user ${where}
         ORDER BY createdAt DESC LIMIT ${q ? "?2" : "?1"}`,
      )
      .bind(...searchArgs, limit)
      .all<UserRow>(),
  ]);

  const rows = usersRes.results ?? [];
  const ids = JSON.stringify(rows.map((u) => u.id));
  const [sessionsRes, tokensRes] = await Promise.all([
    db
      .prepare(
        // SQLite fills bare columns beside a single MAX() from the row holding that maximum, so
        // the place is the most recently active session's.
        `SELECT userId, COUNT(*) AS activeSessions, MAX(updatedAt) AS lastSessionAt,
           city, region, country, network
         FROM session
         WHERE expiresAt > ?1 AND userId IN (SELECT value FROM json_each(?2))
         GROUP BY userId`,
      )
      .bind(now, ids)
      .all<SessionCountRow>(),
    db
      .prepare(
        `SELECT userId, COUNT(*) AS appTokens FROM (
           SELECT userId FROM oauthAccessToken
           WHERE expiresAt > ?1 AND revoked IS NULL AND userId IN (SELECT value FROM json_each(?2))
           UNION ALL
           SELECT userId FROM oauthRefreshToken
           WHERE expiresAt > ?1 AND revoked IS NULL AND userId IN (SELECT value FROM json_each(?2))
         ) GROUP BY userId`,
      )
      .bind(now, ids)
      .all<TokenCountRow>(),
  ]);

  const sessionMap = new Map<string, SessionCountRow>();
  for (const s of sessionsRes.results ?? []) {
    sessionMap.set(s.userId, s);
  }
  const tokenMap = new Map<string, number>();
  for (const t of tokensRes.results ?? []) {
    tokenMap.set(t.userId, Number(t.appTokens ?? 0));
  }
  const adminSet = new Set(adminEmails);

  return {
    users: rows.map((u) => {
      const sess = sessionMap.get(u.id);
      return {
        id: u.id,
        name: u.name?.trim() || u.email,
        email: u.email,
        emailVerified: Boolean(u.emailVerified),
        isAdmin: adminSet.has(u.email.toLowerCase()),
        testIdentity: !adminSet.has(u.email.toLowerCase()) && isTestAddress(u.email),
        activeSessions: Number(sess?.activeSessions ?? 0),
        appTokens: tokenMap.get(u.id) ?? 0,
        lastSessionAt: sess?.lastSessionAt ? Number(sess.lastSessionAt) : null,
        lastSessionPlace: placeLabel(sess),
        createdAt: Number(u.createdAt ?? 0),
      };
    }),
    matched,
    summary: { totalUsers, adminUsers, activeSessions },
  };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Runs a `DELETE … RETURNING id` and returns how many rows it removed. */
async function deleteCounting(db: D1DatabaseLike, sql: string, userId: string): Promise<number> {
  const res = await db.prepare(sql).bind(userId).all<{ id: string }>();
  return res.results?.length ?? 0;
}

/**
 * Signs one user out everywhere (plans/alignment.md D5): deletes their Better Auth sessions AND the
 * OAuth access/refresh tokens their apps hold, so no app can keep using or refresh a token.
 * Consents are kept (the next sign-in to an app does not ask again). JWT access tokens already
 * handed out are stateless and stay valid until they expire (1 hour by default).
 */
export async function revokeUserSessions(
  db: D1DatabaseLike,
  userId: string,
  actorEmail: string | null,
  meta: RequestMeta,
): Promise<RevokeSessionsResult> {
  const targetUser = await db
    .prepare("SELECT id, email FROM user WHERE id = ?")
    .bind(userId)
    .first<{ id: string; email: string }>();
  if (!targetUser) {
    throw new AdminError(404, "User not found");
  }

  // Access tokens first: deleting a refresh token cascades to its access tokens and would hide them
  // from the count.
  const accessTokens = await deleteCounting(
    db,
    "DELETE FROM oauthAccessToken WHERE userId = ? RETURNING id",
    targetUser.id,
  );
  const refreshTokens = await deleteCounting(
    db,
    "DELETE FROM oauthRefreshToken WHERE userId = ? RETURNING id",
    targetUser.id,
  );
  const sessions = await deleteCounting(
    db,
    "DELETE FROM session WHERE userId = ? RETURNING id",
    targetUser.id,
  );
  await logAudit(db, {
    action: AUDIT_ACTIONS.userSessionsRevoked,
    actorEmail,
    target: targetUser.email,
    detail: `Revoked ${plural(sessions, "session")}, ${plural(accessTokens, "access token")} and ${plural(refreshTokens, "refresh token")} for ${targetUser.email}`,
    meta,
  });
  return { ok: true, userId: targetUser.id, sessions, accessTokens, refreshTokens };
}
