// RFC 9728 OAuth 2.0 Protected Resource Metadata for Remy ID's MCP endpoint (/api/mcp).
// Allows MCP clients (Gemini custom connectors, Claude, Cursor, Codex) to discover Remy ID's OAuth 2.1 server.
import { defineHandler } from "void";
import { REMY_ID_ISSUER, REMY_ID_ORIGINS } from "../../lib/setup-spec";

export const GET = defineHandler(() => {
  const origin = REMY_ID_ORIGINS[0];
  return Response.json(
    {
      resource: `${origin}/api/mcp`,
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
