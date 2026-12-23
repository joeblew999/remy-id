// Signed-in user's connected-app grants, shared by REST (src/routes/api/grants.ts).
import { safeParseStringArray } from "./admin";
import type { D1DatabaseLike } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";

interface ConsentRow {
  clientId: string;
  name: string | null;
  scopes: string | null;
  updatedAt: number | string | null;
}

export interface GrantItem {
  clientId: string;
  name: string;
  scopes: Array<string>;
  updatedAt: number | null;
}

export async function listGrants(db: D1DatabaseLike, userId: string): Promise<Array<GrantItem>> {
  const res = await db
    .prepare(
      `SELECT
        oc.clientId AS clientId,
        cl.name AS name,
        oc.scopes AS scopes,
        oc.updatedAt AS updatedAt
      FROM oauthConsent oc
      LEFT JOIN oauthClient cl ON cl.clientId = oc.clientId
      WHERE oc.userId = ?
      ORDER BY oc.updatedAt DESC`,
    )
    .bind(userId)
    .all<ConsentRow>();

  return (res.results ?? []).map((row) => ({
    clientId: row.clientId,
    name: row.name?.trim() || row.clientId,
    scopes: safeParseStringArray(row.scopes),
    updatedAt: row.updatedAt ? Number(row.updatedAt) : null,
  }));
}

/** Deletes the user's consent and every OAuth access/refresh token issued to that client. */
export async function revokeGrant(
  db: D1DatabaseLike,
  userId: string,
  userEmail: string | null,
  clientId: string,
  meta?: RequestMeta,
): Promise<{ ok: true; clientId: string }> {
  await db
    .prepare("DELETE FROM oauthAccessToken WHERE userId = ? AND clientId = ?")
    .bind(userId, clientId)
    .run();
  await db
    .prepare("DELETE FROM oauthRefreshToken WHERE userId = ? AND clientId = ?")
    .bind(userId, clientId)
    .run();
  await db
    .prepare("DELETE FROM oauthConsent WHERE userId = ? AND clientId = ?")
    .bind(userId, clientId)
    .run();

  await logAudit(db, {
    action: AUDIT_ACTIONS.grantRevoked,
    actorEmail: userEmail,
    target: clientId,
    detail: "Revoked consent and active OAuth tokens",
    meta,
  });
  return { ok: true, clientId };
}
