// Admin-only audit log REST endpoint with 24h summary, filters, and 90-day retention pruning.
// Logic lives in src/lib/audit.ts, shared with the oRPC `audit.*` procedures.
import { defineHandler } from "void";
import { AuditPruneRestSchema } from "../../contract/admin";
import { extractRequestMeta, listAudit, pruneAuditLogged } from "../../lib/audit";
import type { AuditCategory, AuditOutcome } from "../../lib/audit";
import {
  NO_STORE_HEADERS,
  dbUnavailableResponse,
  invalidJsonResponse,
  invalidPayloadResponse,
  readJson,
  remyIdEnv,
  requireRestAdmin,
} from "../../lib/rest-admin";

export const GET = defineHandler(async (c) => {
  const env = remyIdEnv(c.env);
  const auth = await requireRestAdmin(c.req.raw, env, { checkOrigin: false });
  if (auth.error) {
    return auth.error;
  }
  if (!env.DB) {
    return Response.json({
      events: [],
      matched: 0,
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

  const data = await listAudit(env.DB, {
    limit: Number.isFinite(limitParam) ? limitParam : 100,
    category,
    outcome,
    search: params.get("q") ?? null,
  });
  return Response.json(data, { headers: NO_STORE_HEADERS });
});

export const POST = defineHandler(async (c) => {
  const req = c.req.raw;
  const env = remyIdEnv(c.env);
  const auth = await requireRestAdmin(req, env, { checkOrigin: true });
  if (auth.error) {
    return auth.error;
  }
  if (!env.DB) {
    return dbUnavailableResponse();
  }
  const body = await readJson(req);
  if (!body.ok) {
    return invalidJsonResponse();
  }
  const parsed = AuditPruneRestSchema.safeParse(body.value);
  if (!parsed.success) {
    return invalidPayloadResponse(parsed.error.issues);
  }
  const result = await pruneAuditLogged(
    env.DB,
    parsed.data.days,
    auth.email,
    extractRequestMeta(req),
  );
  return Response.json(result, { headers: NO_STORE_HEADERS });
});
