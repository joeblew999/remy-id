// Admin-only audit log endpoint showing recent auth and OAuth client events.
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { isAdminEmail, type RemyIdEnv } from "../../lib/admin";
import { listAudit } from "../../lib/audit";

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
    return Response.json({ events: [] });
  }
  const limitParam = Number(new URL(c.req.raw.url).searchParams.get("limit") ?? "100");
  const events = await listAudit(env.DB, Number.isFinite(limitParam) ? limitParam : 100);
  return Response.json({ events });
});
