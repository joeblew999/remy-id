// Signed-in user's connected-app grants for oRPC (`account.grants.*`), on Void's `db`
// (plans/typed-data.md). Consents and tokens are Better Auth's tables (@auth-schema). Better Auth
// writes them on its own session, and a grant just revoked must not show as still there, so the list
// reads the D1 primary first (src/lib/primary-db.ts).
import {
  oauthAccessTokenTable,
  oauthClientTable,
  oauthConsentTable,
  oauthRefreshTokenTable,
} from "@auth-schema";
import { and, db, desc, eq } from "void/db";
import { safeParseStringArray } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { recordAudit } from "./audit";
import type { AuditNote, RequestMeta } from "./audit";
import { primaryDb } from "./primary-db";

export interface GrantItem {
  clientId: string;
  name: string;
  scopes: Array<string>;
  updatedAt: number | null;
}

/** The user's consents, newest first, each with its app's name (the client id when it has none). */
export async function listGrants(userId: string): Promise<Array<GrantItem>> {
  const rows = await primaryDb()
    .select({
      clientId: oauthConsentTable.clientId,
      name: oauthClientTable.name,
      scopes: oauthConsentTable.scopes,
      updatedAt: oauthConsentTable.updatedAt,
    })
    .from(oauthConsentTable)
    .leftJoin(oauthClientTable, eq(oauthClientTable.clientId, oauthConsentTable.clientId))
    .where(eq(oauthConsentTable.userId, userId))
    .orderBy(desc(oauthConsentTable.updatedAt));

  return rows.map((row) => ({
    clientId: row.clientId,
    name: row.name?.trim() || row.clientId,
    // Drizzle decodes the JSON column once: an array for rows Remy ID wrote, a JSON string for rows
    // Better Auth wrote (it encodes arrays itself, then the column encodes again). Both read here.
    scopes: safeParseStringArray(row.scopes),
    updatedAt: row.updatedAt?.getTime() || null,
  }));
}

/** Deletes the user's consent and every OAuth access/refresh token issued to that client. */
export async function revokeGrant(
  userId: string,
  userEmail: string | null,
  clientId: string,
  meta?: RequestMeta,
  note?: AuditNote,
): Promise<{ ok: true; clientId: string }> {
  // One batch: the tokens and the consent go together or not at all.
  await db.batch([
    db
      .delete(oauthAccessTokenTable)
      .where(
        and(eq(oauthAccessTokenTable.userId, userId), eq(oauthAccessTokenTable.clientId, clientId)),
      ),
    db
      .delete(oauthRefreshTokenTable)
      .where(
        and(
          eq(oauthRefreshTokenTable.userId, userId),
          eq(oauthRefreshTokenTable.clientId, clientId),
        ),
      ),
    db
      .delete(oauthConsentTable)
      .where(and(eq(oauthConsentTable.userId, userId), eq(oauthConsentTable.clientId, clientId))),
  ]);

  await recordAudit(note, {
    action: AUDIT_ACTIONS.grantRevoked,
    actorEmail: userEmail,
    target: clientId,
    detail: "Revoked consent and active OAuth tokens",
    meta,
  });
  return { ok: true, clientId };
}
