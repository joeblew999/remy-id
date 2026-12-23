// The MCP connector's OAuth client (REMY_ID_MCP_CLIENT_ID): its readiness for setup.status and its
// removal for setup.remove. Shared by src/app/router.ts (Web + MCP) and, through them, the CLI.
import type { D1DatabaseLike } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import { isClientStaffOnly } from "./policy";
import { REMY_ID_MCP_CLIENT_ID } from "./setup-spec";
import type { McpClientState } from "./setup-spec";

export async function mcpClientState(db: D1DatabaseLike | undefined): Promise<McpClientState> {
  if (!db) {
    return "missing";
  }
  try {
    const row = await db
      .prepare("SELECT disabled FROM oauthClient WHERE clientId = ?")
      .bind(REMY_ID_MCP_CLIENT_ID)
      .first<{ disabled: number | boolean | null }>();
    if (!row) {
      return "missing";
    }
    if (row.disabled) {
      return "disabled";
    }
    return (await isClientStaffOnly(db, REMY_ID_MCP_CLIENT_ID)) ? "ok" : "open";
  } catch {
    return "missing";
  }
}

export const MCP_CLIENT_DETAIL: Record<McpClientState, string> = {
  missing: `No MCP client yet: bun run setup mcp registers ${REMY_ID_MCP_CLIENT_ID}`,
  ok: `${REMY_ID_MCP_CLIENT_ID} registered, staff-only`,
  open: `${REMY_ID_MCP_CLIENT_ID} is open to every user: make it staff-only in /admin/clients`,
  disabled: `${REMY_ID_MCP_CLIENT_ID} is disabled: enable it in /admin/clients`,
};

/**
 * Deletes the MCP client and everything hanging off it (consents, tokens, staff-only policy), so
 * connected MCP clients are signed out. Returns false when there was nothing to delete.
 */
export async function deleteMcpClient(
  db: D1DatabaseLike,
  actorEmail: string,
  meta: RequestMeta,
): Promise<boolean> {
  const existing = await db
    .prepare("SELECT clientId FROM oauthClient WHERE clientId = ?")
    .bind(REMY_ID_MCP_CLIENT_ID)
    .first<{ clientId: string }>();
  if (!existing) {
    return false;
  }
  for (const table of [
    "oauthAccessToken",
    "oauthRefreshToken",
    "oauthConsent",
    "oauthClientResource",
    "client_policy",
    "oauthClient",
  ]) {
    // Table names are constants above, never input.
    await db.prepare(`DELETE FROM ${table} WHERE clientId = ?`).bind(REMY_ID_MCP_CLIENT_ID).run();
  }
  await logAudit(db, {
    action: AUDIT_ACTIONS.clientDeleted,
    actorEmail,
    target: REMY_ID_MCP_CLIENT_ID,
    detail: "Removed the MCP connector client (setup remove)",
    meta,
  });
  return true;
}
