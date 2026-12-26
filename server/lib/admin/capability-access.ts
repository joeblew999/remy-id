// The access columns of the capability catalog (src/lib/admin-catalog.ts), read from each
// procedure's access rule in the contract (src/contract/access.ts) so they can't drift: the scope a
// caller must hold, whether it only reads, and the MCP tool it is (src/lib/mcp-tools.ts). The catalog
// keeps only words and commands; it can't import the contract (the contract imports its enums).
import { getAccessRule } from "../../contract/access";
import type { AccessRule } from "../../contract/access";
import { contractProcedures, mcpToolAccess } from "./mcp-tools";
import { scopeInfo } from "./scopes";
import type { Scope } from "./scopes";

export interface CapabilityAccess {
  rule: AccessRule;
  /** The scope a caller must hold; null when anyone may call it. */
  scope: Scope | null;
  /** True when it changes nothing (a read scope, or anyone may call it). */
  readOnly: boolean;
  /** Its MCP tool name, when an MCP token may call it. */
  mcp: string | null;
}

const PROCEDURES = new Map(contractProcedures().map(({ path, procedure }) => [path, procedure]));

/** Access for the procedure at `rpc` (e.g. "clients.list"); throws for an unknown or rule-less one. */
export function procedureAccess(rpc: string): CapabilityAccess {
  const procedure = PROCEDURES.get(rpc);
  const rule = procedure ? getAccessRule(procedure) : undefined;
  if (!procedure || !rule) {
    throw new Error(`No procedure with an access rule at ${rpc}`);
  }
  const scope = rule.kind === "scope" ? rule.scope : null;
  return {
    rule,
    scope,
    readOnly: scope === null || scopeInfo(scope).kind === "read",
    mcp: mcpToolAccess(procedure)?.name ?? null,
  };
}

/** Access for a catalog row (ADMIN_CAPABILITIES or SELF_CAPABILITIES). */
export function capabilityAccess(capability: { rpc: string }): CapabilityAccess {
  return procedureAccess(capability.rpc);
}
