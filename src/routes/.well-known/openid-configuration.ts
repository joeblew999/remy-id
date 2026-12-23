// Standard root OIDC discovery endpoint served in-process via Void's getAuth(c).handler
// (avoids Cloudflare error 1042 from a Worker self-fetching its own *.workers.dev URL).
import { defineHandler } from "void";
import { getAuth } from "void/auth";

export const GET = defineHandler(async (c) => {
  const url = new URL("/api/auth/.well-known/openid-configuration", c.req.raw.url);
  const res = await getAuth(c).handler(
    new Request(url, { method: "GET", headers: c.req.raw.headers }),
  );
  return new Response(await res.text(), {
    status: res.status,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
  });
});
