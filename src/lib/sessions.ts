// The signed-in person's own Better Auth sessions, for /account (oRPC `account.sessions.*`), on
// Void's `db` (plans/typed-data.md). Every query is scoped to the caller's user id: a session id that
// belongs to someone else is "not found", never revoked. Session tokens never leave the Worker; rows
// are told apart by id and the caller's own row by the id of the session making the request.
// Better Auth writes sessions on its own session, so the list reads the D1 primary first
// (src/lib/primary-db.ts): a device that just signed in shows up.
import { sessionTable } from "@auth-schema";
import { and, db, desc, eq, gt, ne } from "void/db";
import { AdminError } from "./admin";
import { deviceLabel } from "./device";
import { placeLabel } from "./place";
import type { SessionPlace } from "./place";
import { primaryDb } from "./primary-db";

type SessionRow = Pick<
  typeof sessionTable.$inferSelect,
  | "id"
  | "userAgent"
  | "ipAddress"
  | "city"
  | "region"
  | "country"
  | "network"
  | "createdAt"
  | "updatedAt"
  | "expiresAt"
>;

export interface OwnSession {
  id: string;
  /** The session making this request ("This device"). */
  current: boolean;
  /** "Chrome on macOS" (src/lib/device.ts). */
  device: string;
  userAgent: string | null;
  ipAddress: string | null;
  /** Where the session started (src/lib/place.ts); null when nothing is known. */
  place: SessionPlace | null;
  /** "Bangkok, Thailand · AIS Fibre"; null when nothing is known. */
  placeLabel: string | null;
  /** Milliseconds since the epoch. */
  createdAt: number;
  /** Last time Better Auth refreshed the session (roughly: last active). */
  updatedAt: number;
  expiresAt: number;
}

function placeOf(row: SessionRow): SessionPlace | null {
  const place: SessionPlace = {};
  for (const key of ["city", "region", "country", "network"] as const) {
    const value = row[key]?.trim();
    if (value) {
      place[key] = value;
    }
  }
  return Object.keys(place).length > 0 ? place : null;
}

/**
 * The caller's unexpired sessions: this device first, then the most recently active, so an entry
 * someone does not recognise is near the top. `limit`: at most that many (account.export).
 */
export async function listOwnSessions(
  userId: string,
  currentSessionId: string,
  now: number = Date.now(),
  limit?: number,
): Promise<Array<OwnSession>> {
  const rows: Array<SessionRow> = await primaryDb()
    .select({
      id: sessionTable.id,
      userAgent: sessionTable.userAgent,
      ipAddress: sessionTable.ipAddress,
      city: sessionTable.city,
      region: sessionTable.region,
      country: sessionTable.country,
      network: sessionTable.network,
      createdAt: sessionTable.createdAt,
      updatedAt: sessionTable.updatedAt,
      expiresAt: sessionTable.expiresAt,
    })
    .from(sessionTable)
    .where(and(eq(sessionTable.userId, userId), gt(sessionTable.expiresAt, new Date(now))))
    .orderBy(desc(eq(sessionTable.id, currentSessionId)), desc(sessionTable.updatedAt))
    .limit(limit ?? -1);
  return rows.map((row) => {
    const place = placeOf(row);
    return {
      id: row.id,
      current: row.id === currentSessionId,
      device: deviceLabel(row.userAgent),
      userAgent: row.userAgent || null,
      ipAddress: row.ipAddress || null,
      place,
      placeLabel: placeLabel(place),
      createdAt: row.createdAt.getTime(),
      updatedAt: row.updatedAt.getTime(),
      expiresAt: row.expiresAt.getTime(),
    };
  });
}

/**
 * Signs one of the caller's other devices out. This device is refused: ending it here would leave
 * its cookie behind, so it signs out through Better Auth's sign-out like the header button.
 */
export async function revokeOwnSession(
  userId: string,
  currentSessionId: string,
  sessionId: string,
): Promise<{ ok: true; sessionId: string }> {
  if (sessionId === currentSessionId) {
    throw new AdminError(400, "This is the device you're using: sign out instead.");
  }
  const removed = await db
    .delete(sessionTable)
    .where(and(eq(sessionTable.id, sessionId), eq(sessionTable.userId, userId)))
    .returning({ id: sessionTable.id });
  if (removed.length === 0) {
    throw new AdminError(404, "Session not found");
  }
  return { ok: true, sessionId };
}

/** Signs the caller out everywhere except the device making this request. */
export async function revokeOtherOwnSessions(
  userId: string,
  currentSessionId: string,
): Promise<{ ok: true; revoked: number }> {
  const removed = await db
    .delete(sessionTable)
    .where(and(eq(sessionTable.userId, userId), ne(sessionTable.id, currentSessionId)))
    .returning({ id: sessionTable.id });
  return { ok: true, revoked: removed.length };
}
