// One Analytics Engine data point per /api/auth request (src/lib/metrics.ts): its route, HTTP status
// and how long Remy ID took, including the 429s the rate limiters answer before Better Auth runs
// (src/middleware/00.auth-rate-limit.ts, which this wraps: middleware runs in file-name order).
// No D1, nothing awaited: writeDataPoint returns at once. Counts and labels only.
import { defineMiddleware } from "void";
import { recordAuthRequest } from "../lib/metrics";

// Literal, without `satisfies MiddlewarePaths`: /api/auth is Better Auth's (served by Void), not a
// generated route, so the check would refuse it.
export const paths = ["/api/auth/**"];

export default defineMiddleware(async (c, next) => {
  const started = Date.now();
  await next();
  recordAuthRequest(c.req.raw, c.res.status, Date.now() - started);
});
