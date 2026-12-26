// Rate limits on Better Auth's endpoints, before Better Auth (or anything else) touches D1: each
// request adds to Cloudflare rate limiters keyed by client id, email address, access token or IP
// (src/lib/auth-rate-limits.ts says which and why), and over a limit it gets Better Auth's own 429.
// Better Auth's limiter is off (src/auth.ts `rateLimit.enabled: false`): it counted per IP, in D1.
import { defineMiddleware } from "void";
import { authLimitChecks, refusedFor, tooManyRequests } from "../lib/auth/auth-rate-limits";

// Literal, without `satisfies MiddlewarePaths`: /api/auth is Better Auth's (served by Void), not a
// generated route, so the check would refuse it.
export const paths = ["/api/auth/**"];

export default defineMiddleware(async (c, next) => {
  const retryAfter = await refusedFor(c.env, await authLimitChecks(c.req.raw));
  if (retryAfter !== null) {
    return tooManyRequests(retryAfter);
  }
  await next();
});
