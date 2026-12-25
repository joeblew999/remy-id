// The MCP connector's OAuth client (REMY_ID_MCP_CLIENT_ID): its readiness for setup.status and its
// removal for setup.remove. Shared by src/app/router.ts (Web + MCP) and, through them, the CLI.
import { oauthClientTable } from "@auth-schema";
import { eq } from "void/db";
import { tokenScopes } from "./access";
import { safeParseStringArray } from "./admin";
import type { AuditNote, RequestMeta } from "./audit";
import { mcpScopesSupported } from "./bearer";
import { deleteClient } from "./clients";
import { isClientStaffOnly } from "./policy";
import { primaryDb } from "./primary-db";
import { REMY_ID_MCP_CLIENT_ID } from "./setup-spec";
import type { McpClientState } from "./setup-spec";

/**
 * The client's row, read from the D1 primary: Better Auth writes oauthClient on its own session,
 * which never moves this request's bookmark (plans/typed-data.md, "Sessions").
 */
async function mcpClientRow() {
  const row = await primaryDb()
    .select({
      disabled: oauthClientTable.disabled,
      scopes: oauthClientTable.scopes,
      tokenEndpointAuthMethod: oauthClientTable.tokenEndpointAuthMethod,
    })
    .from(oauthClientTable)
    .where(eq(oauthClientTable.clientId, REMY_ID_MCP_CLIENT_ID))
    .get();
  return row ?? null;
}

export async function mcpClientState(): Promise<McpClientState> {
  try {
    const row = await mcpClientRow();
    if (!row) {
      return "missing";
    }
    if (row.disabled) {
      return "disabled";
    }
    if (!(await isClientStaffOnly(REMY_ID_MCP_CLIENT_ID))) {
      return "open";
    }
    if (row.tokenEndpointAuthMethod !== "none") {
      // Registered before stage 8, with a secret: connecting still needs the secrets store.
      return "confidential";
    }
    return tokenScopes(safeParseStringArray(row.scopes)).length > 0 ? "ok" : "stale";
  } catch {
    return "missing";
  }
}

/**
 * The scopes /api/mcp advertises (protected-resource metadata) and names in its 401 challenge:
 * the OIDC ones plus the Remy ID scopes remy-id-mcp is registered for. OIDC only without a client.
 */
export async function mcpRegisteredScopes(): Promise<Array<string>> {
  try {
    const row = await mcpClientRow();
    return mcpScopesSupported(safeParseStringArray(row?.scopes ?? null));
  } catch {
    return mcpScopesSupported([]);
  }
}

export { MCP_CLIENT_DETAIL } from "./setup-spec";

/**
 * Deletes the MCP client and everything hanging off it (consents, tokens, staff-only policy), so
 * connected MCP clients are signed out. Returns false when there was nothing to delete.
 * Same deletion as `clients.delete` (src/lib/clients.ts `deleteClient`), without its safeguards:
 * setup owns this client, and `bun run setup mcp -- --remove` also clears any copy an older setup
 * left in the secrets store.
 */
export async function deleteMcpClient(
  actorEmail: string,
  meta: RequestMeta,
  note?: AuditNote,
): Promise<boolean> {
  const removed = await deleteClient(
    REMY_ID_MCP_CLIENT_ID,
    actorEmail,
    meta,
    "Removed the MCP connector client (setup remove)",
    note,
  );
  return removed !== null;
}
