// Standard root OIDC discovery endpoint proxying Better Auth's mounted metadata route.
import { defineHandler } from "void";

export const GET = defineHandler(async (c) => {
  const origin = new URL(c.req.raw.url).origin;
  const res = await fetch(`${origin}/api/auth/.well-known/openid-configuration`);
  return new Response(await res.text(), {
    status: res.status,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
  });
});
