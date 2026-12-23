// The MCP connector's OAuth client (REMY_ID_MCP_CLIENT_ID): its readiness for setup.status and its
// removal for setup.remove. Shared by src/app/router.ts (Web + MCP) and, through them, the CLI.
import { tokenScopes } from "./access";
import { safeParseStringArray } from "./admin";
import type { D1DatabaseLike } from "./admin";
import type { RequestMeta } from "./audit";
import { mcpScopesSupported } from "./bearer";
import { deleteClient } from "./clients";
import { isClientStaffOnly } from "./policy";
import { REMY_ID_MCP_CLIENT_ID } from "./setup-spec";
import type { McpClientState } from "./setup-spec";

interface McpClientRow {
  disabled: number | boolean | null;
  scopes: string | null;
}

async function mcpClientRow(db: D1DatabaseLike): Promise<McpClientRow | null> {
  return db
    .prepare("SELECT disabled, scopes FROM oauthClient WHERE clientId = ?")
    .bind(REMY_ID_MCP_CLIENT_ID)
    .first<McpClientRow>();
}

export async function mcpClientState(db: D1DatabaseLike | undefined): Promise<McpClientState> {
  if (!db) {
    return "missing";
  }
  try {
    const row = await mcpClientRow(db);
    if (!row) {
      return "missing";
    }
    if (row.disabled) {
      return "disabled";
    }
    if (!(await isClientStaffOnly(db, REMY_ID_MCP_CLIENT_ID))) {
      return "open";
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
export async function mcpRegisteredScopes(db: D1DatabaseLike | undefined): Promise<Array<string>> {
  try {
    const row = db ? await mcpClientRow(db) : null;
    return mcpScopesSupported(safeParseStringArray(row?.scopes ?? null));
  } catch {
    return mcpScopesSupported([]);
  }
}

export const MCP_CLIENT_DETAIL: Record<McpClientState, string> = {
  missing: `No MCP client yet: bun run setup mcp registers ${REMY_ID_MCP_CLIENT_ID}`,
  ok: `${REMY_ID_MCP_CLIENT_ID} registered, staff-only`,
  open: `${REMY_ID_MCP_CLIENT_ID} is open to every user: make it staff-only in /admin/clients`,
  disabled: `${REMY_ID_MCP_CLIENT_ID} is disabled: enable it in /admin/clients`,
  stale: `${REMY_ID_MCP_CLIENT_ID} has no Remy ID scopes yet: bun run setup mcp grants them (then reconnect)`,
};

/**
 * Deletes the MCP client and everything hanging off it (consents, tokens, staff-only policy), so
 * connected MCP clients are signed out. Returns false when there was nothing to delete.
 * Same deletion as `clients.delete` (src/lib/clients.ts `deleteClient`), without its safeguards:
 * setup owns this client, and `bun run setup mcp -- --remove` also clears its NodeWarden copy.
 */
export async function deleteMcpClient(
  db: D1DatabaseLike,
  actorEmail: string,
  meta: RequestMeta,
): Promise<boolean> {
  const removed = await deleteClient(
    db,
    REMY_ID_MCP_CLIENT_ID,
    actorEmail,
    meta,
    "Removed the MCP connector client (setup remove)",
  );
  return removed !== null;
}
