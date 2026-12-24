// The pages that need a signed-in person, checked on the server before the page renders (Void's
// guide/server-routing.md "Protecting a Pages section"), so they also hold when a link or a form gets
// there: /account needs a session; /admin/* needs staff (ADMIN_EMAILS). The procedures behind each
// page still decide for themselves (the contract's scopes); this only keeps the page from rendering.
import { defineMiddleware } from "void";
import { requireAuth } from "void/auth";
import { env } from "void/env";
import type { MiddlewarePaths } from "void/routes";
import { isAdminEmail } from "../lib/admin";

export const paths = ["/account", "/admin/**"] satisfies MiddlewarePaths;

export default defineMiddleware(async (c, next) => {
  const user = requireAuth(c, { throwRedirect: "/sign-in" });
  const staffArea = c.req.path === "/admin" || c.req.path.startsWith("/admin/");
  if (staffArea && !(await isAdminEmail(user.email, { ADMIN_EMAILS: env.ADMIN_EMAILS }))) {
    return c.text("Remy ID's staff pages are for staff (ADMIN_EMAILS).", 403);
  }
  await next();
});
