// oRPC protocol door (/api/rpc/...) for the browser UI and CLI.
import { RPCHandler } from "@orpc/server/fetch";
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { router } from "../../../app/router";

const handler = new RPCHandler(router);

const serve = defineHandler(async (c) => {
  const session = getSession();
  const { matched, response } = await handler.handle(c.req.raw, {
    prefix: "/api/rpc",
    context: {
      userEmail: session?.user.email ?? null,
      env: c.env,
    },
  });
  if (!matched) {
    return c.notFound();
  }
  return response;
});

export const GET = serve;
export const POST = serve;
