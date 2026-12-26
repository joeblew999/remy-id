// RFC 9728 OAuth 2.0 Protected Resource Metadata for Remy ID's MCP endpoint (/api/mcp), so MCP
// clients (Claude, Gemini custom connectors, Cursor, Codex) find Remy ID's OAuth server and which
// scopes to ask for: the OIDC ones plus the Remy ID scopes the connector client (remy-id-mcp) is
// registered for (`bun run setup mcp` grants them; plans/scopes.md). Read per request, never cached.
// The resource and issuer are those of the target this Worker answers for (src/lib/worker-site.ts
// requestSite): staging names staging's own /api/mcp, never production's or another instance's.
import { defineHandler } from "void";
import { NO_STORE_HEADERS } from "../../lib/admin/rest-admin";
import { mcpRegisteredScopes } from "../../lib/setup/setup-mcp";
import { requestSite } from "../../lib/setup/worker-site";

export const GET = defineHandler(async (c) => {
  const site = requestSite(c.req.url, c.env);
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
