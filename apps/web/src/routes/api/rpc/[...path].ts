import { defineHandler } from "void";
import { getAuth } from "../../../auth";
import { appRouter } from "../../../router";

const serve = defineHandler((c) => {
  const handleRpc = getAuth(c.env).rpcHandler(appRouter);
  return handleRpc(c.req.raw);
});

export const GET = serve;
export const POST = serve;
export const OPTIONS = serve;
