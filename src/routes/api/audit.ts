// Admin-only audit log endpoint with 24h summary counts and category/outcome/search filters.
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { isAdminEmail, type RemyIdEnv } from "../../lib/admin";
import { listAudit, type AuditCategory, type AuditOutcome } from "../../lib/audit";

export const GET = defineHandler(async (c) => {
  const session = getSession();
  const email = session?.user?.email?.toLowerCase();
  if (!email) {
    return Response.json({ error: "Sign in required" }, { status: 401 });
  }
  const env = c.env as unknown as RemyIdEnv;
  if (!(await isAdminEmail(email, env))) {
    return Response.json({ error: "Admin access required" }, { status: 403 });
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
  return Response.json(data);
});
