// oRPC protocol door (/api/rpc/...) for the browser UI and CLI.
// Callers (src/app/callers.ts): the browser (session cookie), `bun run admin` after `login`
// (session cookie), any CLI command run through fnox (requests signed with BETTER_AUTH_SECRET, see
// src/lib/admin-signature.ts, acting as the first ADMIN_EMAILS entry), and anonymous callers (the
// public procedures). What each may call is the procedure's access rule (src/app/rpc.ts).
import { RPCHandler } from "@orpc/server/fetch";
import { defineHandler } from "void";
import { getAuth } from "void/auth";
import { accountAuthPort } from "../../../app/account-auth";
import { rpcCaller } from "../../../app/callers";
import { router } from "../../../app/router";

const handler = new RPCHandler(router);

const serve = defineHandler(async (c) => {
  const caller = await rpcCaller(c.req.raw, c.env);
  if (!caller.ok) {
    return caller.response;
  }
  const auth = getAuth(c);
  // Cookies Better Auth sets during a procedure (account.methods.connect's OAuth state).
  const setCookies: Array<string> = [];
  const { matched, response } = await handler.handle(caller.request, {
    prefix: "/api/rpc",
    // `request`: the Origin check for session writes and the audit's request meta. `auth`: signs
    // the notices identity changes send apps. `account`: a session's account linking.
    context: {
      credential: caller.credential,
      env: c.env,
      request: caller.request,
      auth,
      account:
        caller.credential.kind === "session"
          ? accountAuthPort(auth, caller.request.headers, (cookie) => setCookies.push(cookie))
          : undefined,
    },
  });
  if (!matched) {
    return c.notFound();
  }
  if (setCookies.length === 0) {
    return response;
  }
  const withCookies = new Response(response.body, response);
  for (const cookie of setCookies) {
    withCookies.headers.append("set-cookie", cookie);
  }
  return withCookies;
});

export const GET = serve;
export const POST = serve;
