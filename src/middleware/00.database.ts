// Where each request's D1 session starts (plans/typed-data.md; Void's guide/database/d1.md "Read
// replication"). With replicas on, a new request can reach a replica that hasn't caught up yet:
//
// - Sign-in, OAuth (authorize, token, userinfo, revoke), MCP and discovery read the primary first:
//   a lagging replica must never accept a disabled identity, a revoked grant or a used code.
// - /api/rpc carries a D1 bookmark in the X-DB-Bookmark header, which the oRPC client keeps the
//   newest of (src/lib/rpc-client.ts), so whoever saves sees what they saved. Better Auth writes on
//   its own primary-first session and never moves the bookmark, so a procedure that reads its
//   tables reads the primary first.
// - Pages read the primary first too. Their loaders call the router in-process (src/app/page-rpc.ts),
//   and a page saves with `rpc.*()` and then `router.refresh()`: that refresh is a page request,
//   which carries no X-DB-Bookmark (the bookmark lives in the oRPC client's localStorage, and Void's
//   page requests send no header of ours), so a replica could still show what was there before the
//   save. Primary first is always fresh and needs no cookie that could arrive out of order.
// - Everything else (static assets, /health) never runs this file (`paths`).
import { defineMiddleware } from "void";
import { getBookmark, setSession } from "void/db";
import { DB_BOOKMARK_HEADER } from "../lib/db-bookmark";

// Literal, without `satisfies MiddlewarePaths`: /api/auth is Better Auth's (served by Void), not a
// generated route, so the check would refuse it.
export const paths = [
  "/api/auth/**",
  "/api/mcp/**",
  "/.well-known/**",
  "/api/rpc/**",
  "/",
  "/sign-in",
  "/consent",
  "/account",
  "/admin/**",
];

export default defineMiddleware(async (c, next) => {
  if (!c.req.path.startsWith("/api/rpc")) {
    setSession("first-primary");
    await next();
    return;
  }
  // A bookmark is D1's own token (hex groups); anything else is ignored rather than handed to D1.
  const incoming = c.req.header(DB_BOOKMARK_HEADER)?.trim();
  setSession(
    incoming && /^[0-9a-f-]{8,128}$/i.test(incoming)
      ? { bookmark: incoming }
      : "first-unconstrained",
  );
  await next();
  const bookmark = getBookmark();
  if (bookmark) {
    c.header(DB_BOOKMARK_HEADER, bookmark);
  }
  c.header("Cache-Control", "private, no-store");
});
