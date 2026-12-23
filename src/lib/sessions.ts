// The signed-in person's own Better Auth sessions, for /account (oRPC `account.sessions.*`).
// Every query is scoped to the caller's user id: a session id that belongs to someone else is
// "not found", never revoked. Session tokens never leave the Worker; rows are told apart by id and
// the caller's own row by the id of the session making the request.
import { AdminError } from "./admin";
import type { D1DatabaseLike } from "./admin";
import { deviceLabel } from "./device";
import { placeLabel } from "./place";
import type { SessionPlace } from "./place";

interface SessionRow {
  id: string;
  userAgent: string | null;
  ipAddress: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  network: string | null;
  createdAt: number | string;
  updatedAt: number | string;
  expiresAt: number | string;
}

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
 * someone does not recognise is near the top.
 */
export async function listOwnSessions(
  db: D1DatabaseLike,
  userId: string,
  currentSessionId: string,
  now: number = Date.now(),
): Promise<Array<OwnSession>> {
  const res = await db
    .prepare(
      `SELECT id, userAgent, ipAddress, city, region, country, network, createdAt, updatedAt, expiresAt
       FROM session WHERE userId = ?1 AND expiresAt > ?2
       ORDER BY (id = ?3) DESC, updatedAt DESC`,
    )
    .bind(userId, now, currentSessionId)
    .all<SessionRow>();
  return (res.results ?? []).map((row) => {
    const place = placeOf(row);
    return {
      id: row.id,
      current: row.id === currentSessionId,
      device: deviceLabel(row.userAgent),
      userAgent: row.userAgent || null,
      ipAddress: row.ipAddress || null,
      place,
      placeLabel: placeLabel(place),
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      expiresAt: Number(row.expiresAt),
    };
  });
}

/**
 * Signs one of the caller's other devices out. This device is refused: ending it here would leave
 * its cookie behind, so it signs out through Better Auth's sign-out like the header button.
 */
export async function revokeOwnSession(
  db: D1DatabaseLike,
  userId: string,
  currentSessionId: string,
  sessionId: string,
): Promise<{ ok: true; sessionId: string }> {
  if (sessionId === currentSessionId) {
    throw new AdminError(400, "This is the device you're using: sign out instead.");
  }
  const res = await db
    .prepare("DELETE FROM session WHERE id = ? AND userId = ? RETURNING id")
    .bind(sessionId, userId)
    .all<{ id: string }>();
  if ((res.results?.length ?? 0) === 0) {
    throw new AdminError(404, "Session not found");
  }
  return { ok: true, sessionId };
}

/** Signs the caller out everywhere except the device making this request. */
export async function revokeOtherOwnSessions(
  db: D1DatabaseLike,
  userId: string,
  currentSessionId: string,
): Promise<{ ok: true; revoked: number }> {
  const res = await db
    .prepare("DELETE FROM session WHERE userId = ? AND id != ? RETURNING id")
    .bind(userId, currentSessionId)
    .all<{ id: string }>();
  return { ok: true, revoked: res.results?.length ?? 0 };
}
