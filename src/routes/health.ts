// /health: whether the Worker answers, and which release it runs (smoke and uptime monitors).
// /health?deep=1 also checks each part the Worker needs (src/lib/deep-health.ts): D1, KV, email,
// queues, signing keys and the installed release, each with a status and a time. It answers 503
// when any part fails, is never cached, and is limited per IP (HEALTH_DEEP_LIMITER), since each
// call reads D1 and KV. Plain /health stays as it was: no reads, no limit.
import { defineHandler } from "void";
import { isLocalRemyId } from "../lib/admin";
import { refusedFor, requestIp, tooManyRequests } from "../lib/auth-rate-limits";
import { readDeepHealth } from "../lib/deep-health";
import { REMY_ID_COMMIT, REMY_ID_VERSION } from "../lib/version";

export const GET = defineHandler(async (c) => {
  if (new URL(c.req.url).searchParams.get("deep") !== "1") {
    return Response.json({
      ok: true,
      service: "remy-id",
      version: REMY_ID_VERSION,
      commit: REMY_ID_COMMIT,
    });
  }
  const retryAfter = await refusedFor(c.env, [
    { role: "healthDeep", key: `ip:${requestIp(c.req.raw.headers)}` },
  ]);
  if (retryAfter !== null) {
    return tooManyRequests(retryAfter);
  }
  // The Worker's own bindings and vars: `void/env` exposes only the declared ones, and Void's
  // sender (`__VOID_EMAIL_FROM`) is a var Void's email reads from the raw environment.
  const report = await readDeepHealth({ local: isLocalRemyId(c.req.url), env: c.env });
  return Response.json(report, {
    status: report.ok ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
});
