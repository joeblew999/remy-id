// Manage connected OAuth app grants for the currently signed-in user.
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { z } from "zod";
import { safeParseStringArray } from "../../lib/admin";
import type { RemyIdEnv } from "../../lib/admin";
import { logAudit } from "../../lib/audit";

const RevokeGrantSchema = z.object({
  clientId: z.string().min(1),
});

interface ConsentRow {
  clientId: string;
  name: string | null;
  scopes: string | null;
  updatedAt: number | string | null;
}

export const GET = defineHandler(async (c) => {
  const session = getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return Response.json({ error: "Sign in required" }, { status: 401 });
  }
  const env = c.env as unknown as RemyIdEnv;
  const db = env.DB;
  if (!db) {
    return Response.json({ grants: [] });
  }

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

  const grants = (res.results ?? []).map((row) => ({
    clientId: row.clientId,
    name: row.name?.trim() || row.clientId,
    scopes: safeParseStringArray(row.scopes),
    updatedAt: row.updatedAt ? Number(row.updatedAt) : null,
  }));

  return Response.json({ grants });
});

export const DELETE = defineHandler(async (c) => {
  const req = c.req.raw;
  const origin = req.headers.get("origin");
  const url = new URL(req.url);
  if (origin && origin !== url.origin) {
    return Response.json({ error: "Invalid origin" }, { status: 403 });
  }

  const session = getSession();
  const userId = session?.user?.id;
  const userEmail = session?.user?.email ?? null;
  if (!userId) {
    return Response.json({ error: "Sign in required" }, { status: 401 });
  }

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = RevokeGrantSchema.safeParse(json);
  if (!parsed.success) {
    return Response.json({ error: "Invalid payload" }, { status: 400 });
  }

  const env = c.env as unknown as RemyIdEnv;
  const db = env.DB;
  if (!db) {
    return Response.json({ error: "Database binding unavailable" }, { status: 500 });
  }

  const { clientId } = parsed.data;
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
    action: "grant.revoked",
    actorEmail: userEmail,
    target: clientId,
    detail: "Revoked consent and active OAuth tokens",
  });

  return Response.json({ ok: true, clientId });
});
