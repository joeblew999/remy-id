// Stateless Streamable HTTP MCP endpoint (/api/mcp) powered by @orpc/mcp + @modelcontextprotocol/server.
// Exposes the exact same typed procedures from src/app/router.ts as MCP tools (read-only).
// Never returns secret values — only booleans, key names, public GCP project prefix, Apple JWT expiry, and URLs.
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { McpRegistrar } from "@orpc/mcp";
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { router } from "../../app/router";

const registrar = new McpRegistrar(router);

const serve = defineHandler(async (c) => {
  const session = getSession();
  const server = new McpServer({
    name: "remy-id",
    version: "1.0.0",
  });
  await registrar.register(server, {
    context: {
      userEmail: session?.user.email ?? null,
      env: c.env,
    },
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(c.req.raw);
});

export const GET = serve;
export const POST = serve;
export const DELETE = serve;
