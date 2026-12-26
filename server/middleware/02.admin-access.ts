// The Access check (plans/admin-access.md): the second of three locks on what staff use. Cloudflare
// Access stops strangers at the edge; this verifies the token Access signed for each covered
// request (src/lib/admin-access.ts checkAccess); the contract's scope check runs after it,
// unchanged. Before the page gate (02.page-gate.ts, which file-name order puts after this one), so
// a staff page reached without Access (the workers.dev host, a preview URL) is refused here
// rather than sent to /sign-in.
//
// Off until the target is set up: while the Worker has no ACCESS_TEAM_DOMAIN and ACCESS_AUD, every
// request passes (local dev, tests, before `bun run setup access`). Once both are there, anything
// without a valid token is refused: 403, or 503 when the team's keys can't be fetched.
//
// Only the covered paths run it, so the sign-in traffic of a million people never pays for it.
import { defineMiddleware } from "void";
import { getSession } from "void/auth";
import { env } from "void/env";
import { ACCESS_REFUSALS, accessCerts, accessSwitch, checkAccess } from "../lib/admin/admin-access";
import type { AccessVerdict } from "../lib/admin/admin-access";
import { logEvent } from "../lib/shared/log";
import { isStaff } from "../lib/admin/staff";

// Literal, as Void reads `paths` without running the file; they are adminAccessMiddlewarePaths()
// (tests/admin-access.test.ts compares them). Without `satisfies MiddlewarePaths`: the procedure
// prefixes under /api/rpc are not generated routes of their own.
export const paths = [
  "/admin/**",
  "/api/rpc/clients/**",
  "/api/rpc/users/**",
  "/api/rpc/audit/**",
  "/api/rpc/keys/**",
  "/api/rpc/apps/**",
  "/api/rpc/setup/**",
];

export default defineMiddleware(async (c, next) => {
  const access = accessSwitch(env);
  if (access.kind === "off") {
    await next();
    return;
  }
  const verdict: AccessVerdict =
    access.kind === "broken"
      ? {
          ok: false,
          status: 503,
          refusal: "unavailable",
          message: ACCESS_REFUSALS.unavailable,
        }
      : await checkAccess({
          headers: c.req.raw.headers,
          config: access.config,
          keys: accessCerts(access.config.teamDomain),
          isStaff: (email) => isStaff(email, { ADMIN_EMAILS: env.ADMIN_EMAILS }),
          sessionEmail: getSession()?.user.email ?? null,
        });
  if (verdict.ok) {
    await next();
    return;
  }
  logEvent("access.refused", {
    outcome: verdict.status === 503 ? "error" : "refused",
    code: access.kind === "broken" ? "broken_config" : verdict.refusal,
  });
  c.header("Cache-Control", "no-store");
  return c.text(verdict.message, verdict.status);
});
