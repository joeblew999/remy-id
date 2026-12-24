// RFC 9728 OAuth 2.0 Protected Resource Metadata for Remy ID's MCP endpoint (/api/mcp), so MCP
// clients (Claude, Gemini custom connectors, Cursor, Codex) find Remy ID's OAuth server and which
// scopes to ask for: the OIDC ones plus the Remy ID scopes the connector client (remy-id-mcp) is
// registered for (`bun run setup mcp` grants them; plans/scopes.md). Read per request, never cached.
// The resource and issuer are those of the target this Worker answers for (src/lib/setup-spec.ts
// siteForUrl): staging names staging's own /api/mcp, never production's.
import { defineHandler } from "void";
import { NO_STORE_HEADERS } from "../../lib/rest-admin";
import { mcpRegisteredScopes } from "../../lib/setup-mcp";
import { siteForUrl } from "../../lib/setup-spec";

export const GET = defineHandler(async (c) => {
  const site = siteForUrl(c.req.url);
  return Response.json(
    {
      resource: site.mcpUrl,
      authorization_servers: [site.issuer],
      scopes_supported: await mcpRegisteredScopes(),
      bearer_methods_supported: ["header"],
    },
    { headers: NO_STORE_HEADERS },
  );
});
