// Admin-only JWKS signing key lifecycle endpoint (metadata only — privateKey is never returned).
// Supports retiring a key with Authflared's 25-hour grace period and pruning already-expired keys.
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { z } from "zod";
import { isAdminEmail } from "../../lib/admin";
import type { RemyIdEnv } from "../../lib/admin";
import { logAudit } from "../../lib/audit";

const GRACE_PERIOD_MS = 25 * 60 * 60 * 1000;

interface JwksRow {
  id: string;
  alg: string | null;
  crv: string | null;
  createdAt: number | string;
  expiresAt: number | string | null;
}

const KeyActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("retire"), keyId: z.string().min(1) }),
  z.object({ action: z.literal("prune") }),
]);

function toMs(raw: number | string | null): number | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function serializeKeys(rows: Array<JwksRow>) {
  const now = Date.now();
  const sorted = [...rows].sort((a, b) => (toMs(b.createdAt) ?? 0) - (toMs(a.createdAt) ?? 0));
  let foundActive = false;
  return sorted.map((row) => {
    const createdAt = toMs(row.createdAt) ?? 0;
    const expiresAt = toMs(row.expiresAt);
    const expired = expiresAt !== null && expiresAt <= now;
    let status: "active" | "retiring" | "expired" = "retiring";
    if (expired) {
      status = "expired";
    } else if (!foundActive) {
      status = "active";
      foundActive = true;
    }
    return {
      id: row.id,
      alg: row.alg ?? "EdDSA",
      crv: row.crv ?? null,
      createdAt,
      expiresAt,
      status,
    };
  });
}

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
  const res = await env.DB.prepare(
    "SELECT id, alg, crv, createdAt, expiresAt FROM jwks ORDER BY createdAt DESC",
  ).all<JwksRow>();
  return Response.json({ keys: serializeKeys(res.results ?? []) });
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
  const parsed = KeyActionSchema.safeParse(json);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid payload", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const now = Date.now();
  if (parsed.data.action === "retire") {
    const expiresAt = now + GRACE_PERIOD_MS;
    await env.DB.prepare("UPDATE jwks SET expiresAt = ? WHERE id = ?")
      .bind(expiresAt, parsed.data.keyId)
      .run();
    await logAudit(env.DB, {
      action: "keys.retired",
      actorEmail: auth.email,
      target: parsed.data.keyId,
      detail: "Scheduled 25h grace-period retirement",
    });
  } else {
    await env.DB.prepare("DELETE FROM jwks WHERE expiresAt IS NOT NULL AND expiresAt <= ?")
      .bind(now)
      .run();
    await logAudit(env.DB, {
      action: "keys.pruned",
      actorEmail: auth.email,
      target: "jwks",
      detail: "Removed expired signing keys",
    });
  }

  const res = await env.DB.prepare(
    "SELECT id, alg, crv, createdAt, expiresAt FROM jwks ORDER BY createdAt DESC",
  ).all<JwksRow>();
  return Response.json({ keys: serializeKeys(res.results ?? []) });
});
