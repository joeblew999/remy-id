// The /api/mcp door (src/routes/api/mcp.ts is its one-line route): who may connect, and which tools
// they see. Stateless Streamable HTTP: @orpc/mcp + @modelcontextprotocol/server over the same router
// as /api/rpc, so every tool call runs its procedure's access rule (src/app/rpc.ts).
//   1. An OAuth access token Remy ID issued to the MCP connector (remy-id-mcp) for this resource,
//      checked by Better Auth's own validator (`verify`, src/lib/bearer-plugin.ts) and Remy ID's
//      rules (src/lib/bearer.ts): it acts with its Remy ID scopes that remy-id-mcp is still
//      registered for, nothing else.
//   2. A browser session (the staff member's own cookie).
// Staff only (ADMIN_EMAILS, read on every request). The tools offered are the ones the caller's
// scopes unlock (src/lib/mcp-tools.ts derives them from the contract), never secret values.
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { McpRegistrar } from "@orpc/mcp";
import { credentialEmail, effectiveScopes } from "../lib/access";
import type { Credential } from "../lib/access";
import { mcpBearerDecision } from "../lib/bearer";
import type { BearerFacts } from "../lib/bearer";
import { remyIdEnv } from "../lib/env";
import { MCP_TOOLS, isExposedMcpTool } from "../lib/mcp-tools";
import { NO_STORE_HEADERS } from "../lib/rest-admin";
import { mcpRegisteredScopes } from "../lib/setup-mcp";
import type { RemyIdSite } from "../lib/setup-spec";
import { staffCheck } from "../lib/staff";
import { REMY_ID_VERSION } from "../lib/version";
import { requestSite } from "../lib/worker-site";
import { router } from "./router";

// One registry for every request (@orpc/mcp caches routes; plans/scopes.md R8): each request's
// server then drops the tools its caller's scopes don't unlock.
const registrar = new McpRegistrar(router, { filter: (procedure) => isExposedMcpTool(procedure) });

/**
 * RFC 6750 challenge: where to find our metadata (this target's: staging's on staging), which scopes
 * to ask for, and what went wrong.
 */
function challenge(site: RemyIdSite, scopes: ReadonlyArray<string>, description?: string): string {
  const parts = [
    `resource_metadata="${site.mcpMetadataUrl}"`,
    `scope="${scopes.join(" ")}"`,
    ...(description
      ? [`error="invalid_token"`, `error_description="${description.replaceAll('"', "'")}"`]
      : []),
  ];
  return `Bearer ${parts.join(", ")}`;
}

function unauthorized(
  site: RemyIdSite,
  scopes: ReadonlyArray<string>,
  description?: string,
): Response {
  return Response.json(
    description
      ? { error: "invalid_token", error_description: description }
      : { error: "Authentication required" },
    {
      status: 401,
      headers: { ...NO_STORE_HEADERS, "www-authenticate": challenge(site, scopes, description) },
    },
  );
}

type Door = { ok: true; credential: Credential } | { ok: false; description: string };

async function bearerDoor(
  site: RemyIdSite,
  token: string,
  registered: ReadonlyArray<string>,
  verify: (token: string) => Promise<BearerFacts | null>,
): Promise<Door> {
  const facts = await verify(token);
  if (!facts) {
    return { ok: false, description: "The access token is not valid." };
  }
  const decision = mcpBearerDecision(facts, registered, site.mcpUrl);
  return decision.ok
    ? { ok: true, credential: decision.credential }
    : { ok: false, description: decision.description };
}

export interface McpDoorDeps {
  /** Better Auth's token check (the server-only remyVerifyBearer endpoint). */
  verify: (token: string) => Promise<BearerFacts | null>;
  /** The browser session's credential (anonymous without one). */
  session: () => Credential;
}

export async function serveMcp(req: Request, rawEnv: unknown, deps: McpDoorDeps) {
  const env = remyIdEnv(rawEnv);
  const site = requestSite(req.url, rawEnv);
  const scopesSupported = await mcpRegisteredScopes();
  const authHeader = req.headers.get("authorization")?.trim() ?? "";
  const bearer = /^bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim();
  const door: Door = bearer
    ? await bearerDoor(site, bearer, scopesSupported, deps.verify)
    : { ok: true, credential: deps.session() };

  if (!door.ok) {
    return unauthorized(site, scopesSupported, door.description);
  }
  const { credential } = door;
  if (credential.kind === "anonymous") {
    return unauthorized(site, scopesSupported);
  }
  const isStaff = staffCheck(env);
  if (!(await isStaff(credentialEmail(credential)))) {
    return Response.json(
      { error: "Admin access required (the account must be staff)." },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  const server = new McpServer({ name: "remy-id", version: REMY_ID_VERSION });
  const registered = await registrar.register(server, {
    // `request`: audit meta, and the Origin check for a browser session's writes.
    context: { credential, env: rawEnv, request: req },
  });
  // Offer only what this caller's scopes unlock (a call would be refused anyway).
  const held = await effectiveScopes(credential, isStaff);
  for (const tool of MCP_TOOLS) {
    if (!held.has(tool.scope)) {
      registered.tools[tool.name]?.remove();
    }
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(req);
}
