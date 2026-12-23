// Stateless Streamable HTTP MCP endpoint (/api/mcp) powered by @orpc/mcp + @modelcontextprotocol/server.
// Locked down to ADMIN_EMAILS only via either:
//   1. Browser admin session (`getSession()`).
//   2. OAuth 2.1 Bearer access token issued by Remy ID (`/api/auth/oauth2/userinfo`).
// Exposes read-only typed procedures from src/app/router.ts plus the allow-listed write tool
// `setup_remove` (see src/lib/mcp-tools.ts) — never secret values.
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { McpRegistrar } from "@orpc/mcp";
import { defineHandler } from "void";
import { getAuth, getSession } from "void/auth";
import { router } from "../../app/router";
import { isAdminEmail } from "../../lib/admin";
import type { RemyIdEnv } from "../../lib/admin";
import { isExposedMcpTool } from "../../lib/mcp-tools";
import { REMY_ID_MCP_METADATA_URL } from "../../lib/setup-spec";

// Only read-only tools plus MCP_WRITE_TOOLS (setup_remove) are registered. Without this filter
// @orpc/mcp would expose every procedure (mutations included).
const registrar = new McpRegistrar(router, { filter: (procedure) => isExposedMcpTool(procedure) });
const PROTECTED_RESOURCE_METADATA = REMY_ID_MCP_METADATA_URL;

function unauthorizedResponse(): Response {
  return Response.json(
    { error: "Authentication required" },
    {
      status: 401,
      headers: {
        "www-authenticate": `Bearer resource_metadata="${PROTECTED_RESOURCE_METADATA}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

async function resolveBearerEmail(
  c: Parameters<Parameters<typeof defineHandler>[0]>[0],
  authorization: string,
): Promise<string | null> {
  const userInfoUrl = new URL("/api/auth/oauth2/userinfo", c.req.raw.url);
  const res = await getAuth(c).handler(
    new Request(userInfoUrl, {
      method: "GET",
      headers: { authorization },
    }),
  );
  if (!res.ok) {
    return null;
  }
  const data = (await res.json()) as { email?: unknown };
  return typeof data.email === "string" && data.email.trim() ? data.email.trim() : null;
}

const serve = defineHandler(async (c) => {
  const env = c.env as unknown as RemyIdEnv;
  const authHeader = c.req.raw.headers.get("authorization")?.trim() ?? "";
  let userEmail: string | null = null;

  if (authHeader.toLowerCase().startsWith("bearer ")) {
    userEmail = await resolveBearerEmail(c, authHeader);
  } else {
    const session = getSession();
    userEmail = session?.user.email ?? null;
  }

  if (!userEmail) {
    return unauthorizedResponse();
  }
  if (!(await isAdminEmail(userEmail, env))) {
    return Response.json(
      { error: "Admin access required (email must be in ADMIN_EMAILS)." },
      {
        status: 403,
        headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
      },
    );
  }

  const server = new McpServer({
    name: "remy-id",
    version: "1.0.0",
  });
  await registrar.register(server, {
    context: {
      userEmail,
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
