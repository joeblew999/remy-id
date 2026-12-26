import { defineHandler } from "void";
import { getAuth } from "../../auth";

const serve = defineHandler(async (c) => {
  const res = await getAuth(c.env).handleAuth(c.req.raw);
  return res ?? c.notFound();
});

export const GET = serve;
export const POST = serve;
export const OPTIONS = serve;
