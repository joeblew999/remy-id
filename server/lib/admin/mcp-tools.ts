// Which oRPC procedures /api/mcp exposes, derived from each procedure's access rule
// (src/contract/access.ts), never from a hand-kept list. A procedure is an MCP tool when:
//   - it carries `mcp.tool({ name })` (requires()/anonymous() add one, only for token scopes), and
//   - the scope its rule names (for an anonymous rule, its `fullView`) may ride on an MCP token
//     (src/lib/scopes.ts: bearer "default" or "opt-in"), and
//   - its hints are exactly annotationsFor(that scope's kind) (read hints for an anonymous rule),
//     so MCP clients know which tools change things and which to ask the person about first.
// @orpc/mcp would otherwise publish every procedure in the router (mutations included) as a tool.
// Used by src/routes/api/mcp.ts (registrar filter), src/lib/capability-access.ts (the catalog's MCP
// column) and the alignment tests.
import type { AnyProcedureContract } from "@orpc/contract";
import { getMcpToolMeta } from "@orpc/mcp";
import { contract } from "../../contract";
import { getAccessRule } from "../../contract/access";
import { annotationsFor, isBearerScope, scopeInfo } from "./scopes";
import type { BearerScope, McpHints, ScopeKind } from "./scopes";

/** A contract or implemented procedure (both carry their meta under "~orpc"). */
type ProcedureLike = AnyProcedureContract;

/** What a procedure is as an MCP tool: its name, the token scope that unlocks it, its kind. */
export interface McpToolAccess {
  name: string;
  scope: BearerScope;
  kind: ScopeKind;
}

const HINT_KEYS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const satisfies ReadonlyArray<keyof McpHints>;

function sameHints(want: McpHints, have: Partial<McpHints>): boolean {
  return HINT_KEYS.every((key) => want[key] === have[key]);
}

/** The tool a procedure is for MCP tokens, or null when it must never be one. */
export function mcpToolAccess(procedure: ProcedureLike): McpToolAccess | null {
  const tool = getMcpToolMeta(procedure);
  const rule = getAccessRule(procedure);
  if (!tool?.name || !rule) {
    return null;
  }
  const scope = rule.kind === "scope" ? rule.scope : rule.fullView;
  if (!scope || !isBearerScope(scope)) {
    return null;
  }
  const kind: ScopeKind = rule.kind === "scope" ? scopeInfo(scope).kind : "read";
  return sameHints(annotationsFor(kind), tool.annotations ?? {})
    ? { name: tool.name, scope, kind }
    : null;
}

/** Registrar filter for /api/mcp: true only for procedures that are tools by their access rule. */
export function isExposedMcpTool(procedure: ProcedureLike): boolean {
  return mcpToolAccess(procedure) !== null;
}

/** Exposed and read-only (its scope is a read scope, or anyone may call it). */
export function isReadOnlyMcpTool(procedure: ProcedureLike): boolean {
  return mcpToolAccess(procedure)?.kind === "read";
}

function isProcedureContract(node: unknown): node is AnyProcedureContract {
  return typeof node === "object" && node !== null && "~orpc" in node;
}

/** Every procedure in the contract with its dotted path (e.g. "clients.list"). */
export function contractProcedures(
  node: unknown = contract,
  path: Array<string> = [],
): Array<{ path: string; procedure: AnyProcedureContract }> {
  if (isProcedureContract(node)) {
    return [{ path: path.join("."), procedure: node }];
  }
  if (typeof node !== "object" || node === null) {
    return [];
  }
  return Object.entries(node).flatMap(([key, child]) => contractProcedures(child, [...path, key]));
}

/** Every MCP tool /api/mcp can expose, with its procedure path, in contract order. */
export const MCP_TOOLS: ReadonlyArray<McpToolAccess & { path: string }> =
  contractProcedures().flatMap(({ path, procedure }) => {
    const tool = mcpToolAccess(procedure);
    return tool ? [{ ...tool, path }] : [];
  });

/** Names of the tools /api/mcp exposes, in contract order. */
export const MCP_TOOL_NAMES: ReadonlyArray<string> = MCP_TOOLS.map((tool) => tool.name);

/**
 * The tools that change something (agents may call them; admin-only and audited), each with
 * whether it is destructive (MCP clients ask the person before every call). Derived: a tool's
 * scope kind decides, e.g. `setup_remove` and `clients_delete` (destructive), `setup_restore` (not).
 */
export const MCP_WRITE_TOOL_RULES: Readonly<Record<string, { destructive: boolean }>> =
  Object.fromEntries(
    MCP_TOOLS.flatMap((tool) =>
      tool.kind === "read" ? [] : [[tool.name, { destructive: tool.kind === "destructive" }]],
    ),
  );

export const MCP_WRITE_TOOLS: ReadonlyArray<string> = Object.keys(MCP_WRITE_TOOL_RULES);
