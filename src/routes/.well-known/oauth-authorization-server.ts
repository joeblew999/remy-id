// Standard root OAuth 2.0 Authorization Server metadata endpoint (RFC 8414).
import { defineHandler } from "void";

export const GET = defineHandler(async (c) => {
  const origin = new URL(c.req.raw.url).origin;
  const res = await fetch(`${origin}/api/auth/.well-known/oauth-authorization-server`);
  return new Response(await res.text(), {
    status: res.status,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
  });
});
