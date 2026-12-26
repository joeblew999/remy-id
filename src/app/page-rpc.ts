// The oRPC router for page loaders (each page's `.server.ts`, Void's guide/pages-routing/loaders.md):
// called in-process with the context /api/rpc builds from the same request (src/app/callers.ts),
// so every procedure's access rule, scopes and audit apply exactly as over HTTP. Loaders never
// query the database themselves; writes stay `rpc.*()` from the page, then `router.refresh()`.
//
//   export const loader = defineHandler(async (c) => {
//     const rpc = await pageRpc(c);
//     const [viewer, list] = await Promise.all([
//       pageViewer(c, rpc),
//       pageRead(rpc.users.list({}), "Could not load users."),
//     ]);
//     return { viewer, ...list };
//   });
//
// A sign-in or staff refusal from the router becomes Void's error handling with its status (401,
// 403): an HTTPException. Any other failure is the page's own words (`error`), as the browser-side
// loading showed it before, so the rest of the page still renders.
import { createRouterClient } from "@orpc/server";
import type { RouterClient } from "@orpc/server";
import { HTTPException } from "hono/http-exception";
import type { CloudContext } from "void";
import type { AccountMe } from "../contract/account";
import { rpcAccessProblem, rpcErrorMessage } from "../lib/shared/rpc-errors";
import "../lib/shared/page-shared";
import { rpcCaller, rpcContext } from "./callers";
import { router } from "./router";

export type PageRpc = RouterClient<typeof router>;

/** The router as this page request's caller (its session, or anonymous). */
export async function pageRpc(c: CloudContext): Promise<PageRpc> {
  const caller = await rpcCaller(c.req.raw, c.env);
  if (!caller.ok) {
    // A page request signed with a signature that doesn't verify (what /api/rpc answers 401).
    throw new HTTPException(401, { message: "Invalid admin signature" });
  }
  return createRouterClient(router, { context: rpcContext(c, caller) });
}

/** A sign-in or staff refusal from the router as Void's error page with its status; else null. */
function pageRefusal(error: unknown): HTTPException | null {
  const problem = rpcAccessProblem(error);
  if (!problem) {
    return null;
  }
  return new HTTPException(problem === "signed_out" ? 401 : 403, {
    message: rpcErrorMessage(error, problem === "signed_out" ? "Sign in" : "Forbidden"),
  });
}

/**
 * Who is looking (`account.me`, anyone may ask), for the page's `can(viewer, scope)`, also handed
 * to the root layout as shared data for its header links (src/lib/page-shared.ts).
 */
export async function pageViewer(c: CloudContext, rpc: PageRpc): Promise<AccountMe> {
  const viewer = await rpc.account.me({}).catch((error: unknown) => {
    throw pageRefusal(error) ?? error;
  });
  c.set("shared", {
    ...c.get("shared"),
    viewer: { signedIn: viewer.signedIn, isAdmin: viewer.isAdmin },
  });
  return viewer;
}

/** One read for a page: its data, or the words to show in its place. */
export type PageRead<T> = { data: T; error: null } | { data: null; error: string };

/** Runs one read; a sign-in or staff refusal throws Void's error (401 / 403). */
export async function pageRead<T>(read: Promise<T>, fallback: string): Promise<PageRead<T>> {
  try {
    return { data: await read, error: null };
  } catch (error) {
    const refusal = pageRefusal(error);
    if (refusal) {
      throw refusal;
    }
    return { data: null, error: rpcErrorMessage(error, fallback) };
  }
}
