// The pages that need a signed-in person, checked on the server before the page renders (Void's
// guide/server-routing.md "Protecting a Pages section"), so they also hold when a link or a form gets
// there: /account needs a session; /admin/* needs staff (src/lib/staff.ts isStaff). The procedures behind each
// page still decide for themselves (the contract's scopes); this only keeps the page from rendering.
//
// Someone signed in who isn't staff gets 403 as Void's error page (src/pages/_error.tsx, in their
// language, with a way to their account): an HTTPException thrown here renders the root `_error`
// without running the page's loader (guide/pages-routing/errors.md). Its message is what a page
// action or a non-page request gets instead, so it names no internal machinery.
import { HTTPException } from "hono/http-exception";
import { defineMiddleware } from "void";
import { requireAuth } from "void/auth";
import { env } from "void/env";
import type { MiddlewarePaths } from "void/routes";
import { isStaff } from "../lib/admin/staff";
import "../lib/shared/page-shared";

export const paths = ["/account", "/admin/**"] satisfies MiddlewarePaths;

/** What a page action or a non-page request under /admin hears when the caller isn't staff. */
const STAFF_ONLY_MESSAGE = "This area is for staff.";

export default defineMiddleware(async (c, next) => {
  const user = requireAuth(c, { throwRedirect: "/sign-in" });
  const staffArea = c.req.path === "/admin" || c.req.path.startsWith("/admin/");
  if (staffArea && !(await isStaff(user.email, { ADMIN_EMAILS: env.ADMIN_EMAILS }))) {
    // The header's links for who is looking (src/lib/page-shared.ts): their account, no Admin.
    c.set("shared", { ...c.get("shared"), viewer: { signedIn: true, isAdmin: false } });
    throw new HTTPException(403, { message: STAFF_ONLY_MESSAGE });
  }
  await next();
});
