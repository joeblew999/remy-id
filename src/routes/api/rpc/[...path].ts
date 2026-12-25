// oRPC protocol door (/api/rpc/...) for the browser UI and CLI.
// Callers (src/app/callers.ts): the browser (session cookie), `bun run admin` after `login` (the
// person's own access token for the target's command-line client, checked by Better Auth), CLI
// automation run through the target runner (requests signed with BETTER_AUTH_SECRET, see
// src/lib/admin-signature.ts, acting as the first ADMIN_EMAILS entry), and anonymous callers (the
// public procedures). What each may call is the procedure's access rule (src/app/rpc.ts). Page
// loaders call the same router in-process with the same context (src/app/page-rpc.ts).
import { RPCHandler } from "@orpc/server/fetch";
import { defineHandler } from "void";
import { getAuth } from "void/auth";
import { rpcCaller, rpcContext } from "../../../app/callers";
import { router } from "../../../app/router";

const handler = new RPCHandler(router);

const serve = defineHandler(async (c) => {
  const caller = await rpcCaller(
    c.req.raw,
    c.env,
    async (token) => (await getAuth(c).api.remyVerifyBearer({ body: { token } })).facts,
  );
  if (!caller.ok) {
    return caller.response;
  }
  // Cookies Better Auth sets during a procedure (account.methods.connect's OAuth state) reach the
  // browser through Void, which forwards what `getAuth(c).api.*` sets (tests/http.test.ts).
  const { matched, response } = await handler.handle(caller.request, {
    prefix: "/api/rpc",
    context: rpcContext(c, caller),
  });
  if (!matched) {
    return c.notFound();
  }
  return response;
});

export const GET = serve;
export const POST = serve;
