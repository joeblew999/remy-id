// Admin-only audit log endpoint with 24h summary, filters, and 90-day retention pruning.
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { z } from "zod";
import { isAdminEmail } from "../../lib/admin";
import type { RemyIdEnv } from "../../lib/admin";
import { extractRequestMeta, listAudit, logAudit, pruneAudit } from "../../lib/audit";
import type { AuditCategory, AuditOutcome } from "../../lib/audit";

const PruneSchema = z.object({
  action: z.literal("prune"),
  days: z.number().int().min(1).max(3650).default(90),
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
    return Response.json({
      events: [],
      summary24h: { total: 0, succeeded: 0, failed: 0, auth: 0, admin: 0 },
    });
  }
  const params = new URL(c.req.raw.url).searchParams;
  const limitParam = Number(params.get("limit") ?? "100");
  const rawCategory = params.get("category");
  const rawOutcome = params.get("outcome");
  const category: AuditCategory | null =
    rawCategory === "auth" || rawCategory === "admin" ? rawCategory : null;
  const outcome: AuditOutcome | null =
    rawOutcome === "success" || rawOutcome === "failure" ? rawOutcome : null;
  const search = params.get("q") ?? null;

  const data = await listAudit(env.DB, {
    limit: Number.isFinite(limitParam) ? limitParam : 100,
    category,
    outcome,
    search,
  });
  return Response.json(data, {
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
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
  const parsed = PruneSchema.safeParse(json);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid payload", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const deleted = await pruneAudit(env.DB, parsed.data.days);
  await logAudit(env.DB, {
    action: "audit.pruned",
    actorEmail: auth.email,
    target: "audit_log",
    detail: `Removed ${deleted} events older than ${parsed.data.days} days`,
    meta: extractRequestMeta(req),
  });
  return Response.json(
    { deleted, days: parsed.data.days },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
});
