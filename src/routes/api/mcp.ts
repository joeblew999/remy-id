// /api/mcp, the MCP transport generated from the contract: who may connect and which tools they see
// live in src/app/mcp-door.ts. Tokens are checked by Better Auth (src/lib/bearer-plugin.ts).
import { defineHandler } from "void";
import { getAuth } from "void/auth";
import { sessionCredential } from "../../app/callers";
import { serveMcp } from "../../app/mcp-door";

const serve = defineHandler(async (c) =>
  serveMcp(c.req.raw, c.env, {
    verify: async (token) => (await getAuth(c).api.remyVerifyBearer({ body: { token } })).facts,
    session: sessionCredential,
  }),
);

export const GET = serve;
export const POST = serve;
export const DELETE = serve;
