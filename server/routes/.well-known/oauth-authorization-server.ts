// Standard root OAuth 2.0 Authorization Server metadata endpoint (RFC 8414), served in-process
// via Void's getAuth(c).handler (avoids Cloudflare error 1042 self-fetch).
// The same for everyone on an origin: kept in KV for 5 minutes (src/lib/public-cache.ts), so most
// requests never run Better Auth, and sent with a public max-age of the same length.
import { defineHandler } from "void";
import { getAuth } from "void/auth";
import { DISCOVERY_TTL_SECONDS, cachedDiscovery } from "../../lib/shared/public-cache";

export const GET = defineHandler(async (c) => {
  const url = new URL("/api/auth/.well-known/oauth-authorization-server", c.req.raw.url);
  const doc = await cachedDiscovery("oauth-authorization-server", url.origin, async () => {
    const res = await getAuth(c).handler(
      new Request(url, { method: "GET", headers: c.req.raw.headers }),
    );
    return { status: res.status, body: await res.text() };
  });
  return new Response(doc.body, {
    status: doc.status,
    headers: {
      "content-type": "application/json",
      "cache-control": `public, max-age=${DISCOVERY_TTL_SECONDS}`,
    },
  });
});
