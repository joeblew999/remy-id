// RFC 9728 OAuth 2.0 Protected Resource Metadata for Remy ID's MCP endpoint (/api/mcp), so MCP
// clients (Claude, Gemini custom connectors, Cursor, Codex) find Remy ID's OAuth server and which
// scopes to ask for: the OIDC ones plus the Remy ID scopes the connector client (remy-id-mcp) is
// registered for (`bun run setup mcp` grants them; plans/scopes.md). Read per request, never cached.
import { defineHandler } from "void";
import { remyIdEnv } from "../../lib/env";
import { NO_STORE_HEADERS } from "../../lib/rest-admin";
import { mcpRegisteredScopes } from "../../lib/setup-mcp";
import { REMY_ID_ISSUER, REMY_ID_MCP_URL } from "../../lib/setup-spec";

export const GET = defineHandler(async (c) => {
  return Response.json(
    {
      resource: REMY_ID_MCP_URL,
      authorization_servers: [REMY_ID_ISSUER],
      scopes_supported: await mcpRegisteredScopes(remyIdEnv(c.env).DB),
      bearer_methods_supported: ["header"],
    },
    { headers: NO_STORE_HEADERS },
  );
});
