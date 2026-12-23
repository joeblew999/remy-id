// RFC 9728 OAuth 2.0 Protected Resource Metadata for Remy ID's MCP endpoint (/api/mcp).
// Allows MCP clients (Gemini custom connectors, Claude, Cursor, Codex) to discover Remy ID's OAuth 2.1 server.
import { defineHandler } from "void";
import { REMY_ID_ISSUER, REMY_ID_MCP_URL } from "../../lib/setup-spec";

export const GET = defineHandler(() => {
  return Response.json(
    {
      resource: REMY_ID_MCP_URL,
      authorization_servers: [REMY_ID_ISSUER],
      scopes_supported: ["openid", "email", "profile"],
      bearer_methods_supported: ["header"],
    },
    {
      headers: {
        "cache-control": "public, max-age=300",
        "x-content-type-options": "nosniff",
      },
    },
  );
});
