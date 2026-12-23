// Admin-only Users & Sessions endpoint: search users, inspect active sessions, revoke all sessions.
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { z } from "zod";
import { isAdminEmail, readAdminEmails } from "../../lib/admin";
import type { RemyIdEnv } from "../../lib/admin";
import { extractRequestMeta, logAudit } from "../../lib/audit";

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
}

const UserActionSchema = z.object({
  action: z.literal("revoke_sessions"),
  userId: z.string().min(1),
});

async function requireAdmin(env: RemyIdEnv) {
  const session = getSession();
  const email = session?.user?.email?.toLowerCase();
  if (!email) {
    return { error: Response.json({ error: "Sign in required" }, { status: 401 }), email: null };
  }
  if (!(await isAdminEmail(email, env))) {
    return {
      error: Response.json({ error: "Admin access required" }, { status: 403 }),
      email: null,
    };
  }
  return { error: null, email };
}

export const GET = defineHandler(async (c) => {
  const env = c.env as unknown as RemyIdEnv;
  const auth = await requireAdmin(env);
  if (auth.error) {
    return auth.error;
  }
  if (!env.DB) {
    return Response.json({ error: "Database binding unavailable" }, { status: 500 });
  }

  const params = new URL(c.req.raw.url).searchParams;
  const q = params.get("q")?.trim().toLowerCase() ?? "";
  const limit = Math.min(Math.max(1, Number(params.get("limit") ?? "100") || 100), 250);
  const now = Date.now();
  const adminSet = new Set(await readAdminEmails(env));

  const usersRes = await env.DB.prepare(
    "SELECT id, name, email, emailVerified, createdAt FROM user ORDER BY createdAt DESC LIMIT 500",
  ).all<UserRow>();
  const sessionsRes = await env.DB.prepare(
    `SELECT userId, COUNT(*) as activeSessions, MAX(updatedAt) as lastSessionAt
       FROM session
       WHERE expiresAt > ?
       GROUP BY userId`,
  )
    .bind(now)
    .all<SessionCountRow>();

  const sessionMap = new Map<string, { activeSessions: number; lastSessionAt: number | null }>();
  let totalActiveSessions = 0;
  for (const s of sessionsRes.results ?? []) {
    const count = Number(s.activeSessions ?? 0);
    totalActiveSessions += count;
    sessionMap.set(s.userId, {
      activeSessions: count,
      lastSessionAt: s.lastSessionAt ? Number(s.lastSessionAt) : null,
    });
  }

  const allUsers = (usersRes.results ?? []).map((u) => {
    const sess = sessionMap.get(u.id);
    const email = u.email.toLowerCase();
    return {
      id: u.id,
      name: u.name?.trim() || u.email,
      email: u.email,
      emailVerified: Boolean(u.emailVerified),
      isAdmin: adminSet.has(email),
      activeSessions: sess?.activeSessions ?? 0,
      lastSessionAt: sess?.lastSessionAt ?? null,
      createdAt: Number(u.createdAt ?? 0),
    };
  });

  const adminUsers = allUsers.filter((u) => u.isAdmin).length;
  const filtered = q
    ? allUsers.filter(
        (u) =>
          u.email.toLowerCase().includes(q) ||
          u.name.toLowerCase().includes(q) ||
          u.id.toLowerCase().includes(q),
      )
    : allUsers;

  return Response.json(
    {
      users: filtered.slice(0, limit),
      summary: {
        totalUsers: allUsers.length,
        adminUsers,
        activeSessions: totalActiveSessions,
      },
    },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
});

export const POST = defineHandler(async (c) => {
  const req = c.req.raw;
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) {
    return Response.json({ error: "Invalid origin" }, { status: 403 });
  }
  const env = c.env as unknown as RemyIdEnv;
  const auth = await requireAdmin(env);
  if (auth.error) {
    return auth.error;
  }
  if (!env.DB) {
    return Response.json({ error: "Database binding unavailable" }, { status: 500 });
  }

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = UserActionSchema.safeParse(json);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid payload", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const targetUser = await env.DB.prepare("SELECT id, email FROM user WHERE id = ?")
    .bind(parsed.data.userId)
    .first<{ id: string; email: string }>();
  if (!targetUser) {
    return Response.json({ error: "User not found" }, { status: 404 });
  }

  await env.DB.prepare("DELETE FROM session WHERE userId = ?").bind(targetUser.id).run();
  await logAudit(env.DB, {
    action: "user.sessions_revoked",
    actorEmail: auth.email,
    target: targetUser.email,
    detail: `Revoked all active sessions for ${targetUser.email}`,
    meta: extractRequestMeta(req),
  });

  return Response.json(
    { ok: true, userId: targetUser.id },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
});
