// Which oRPC procedures /api/mcp may expose: those tagged `mcp.tool({ annotations: { readOnlyHint: true } })`,
// plus the few write tools named in MCP_WRITE_TOOL_RULES (each must be tagged readOnlyHint: false
// and the exact destructiveHint listed there, so MCP clients know whether to ask before calling it).
// @orpc/mcp would otherwise publish every procedure in the router (mutations included) as a tool.
// Used by src/routes/api/mcp.ts (registrar filter) and tests/admin-alignment.test.ts.
import { getMcpToolMeta } from "@orpc/mcp";
import type { AnyProcedureContract } from "@orpc/contract";
import { contract } from "../contract";

type ProcedureLike = Parameters<typeof getMcpToolMeta>[0];

/** Registrar filter: true only for procedures explicitly marked as read-only MCP tools. */
export function isReadOnlyMcpTool(procedure: ProcedureLike): boolean {
  const meta = getMcpToolMeta(procedure);
  return Boolean(meta?.name) && meta?.annotations?.readOnlyHint === true;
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

/**
 * Write tools agents may call over MCP (admins only, audited), with whether each is destructive.
 * - `setup_remove` undoes a setup item (destructive); for items only a terminal can change it
 *   returns the command instead of acting.
 * - `setup_restore` sets an item up again where the Worker can (email codes back on); not
 *   destructive. Items whose secrets live in NodeWarden get their terminal command instead.
 * Every other mutation stays hidden from MCP.
 */
export const MCP_WRITE_TOOL_RULES: Readonly<Record<string, { destructive: boolean }>> = {
  setup_remove: { destructive: true },
  setup_restore: { destructive: false },
};

export const MCP_WRITE_TOOLS: ReadonlyArray<string> = Object.keys(MCP_WRITE_TOOL_RULES);

/** Registrar filter: read-only tools, plus the allow-listed write tools with matching hints. */
export function isExposedMcpTool(procedure: ProcedureLike): boolean {
  if (isReadOnlyMcpTool(procedure)) {
    return true;
  }
  const meta = getMcpToolMeta(procedure);
  const name = meta?.name ?? "";
  const rule = Object.hasOwn(MCP_WRITE_TOOL_RULES, name) ? MCP_WRITE_TOOL_RULES[name] : undefined;
  return (
    rule !== undefined &&
    meta?.annotations?.readOnlyHint === false &&
    meta.annotations.destructiveHint === rule.destructive
  );
}

/** Names of the tools /api/mcp exposes, in contract order. */
export const MCP_TOOL_NAMES: Array<string> = contractProcedures().flatMap(({ procedure }) => {
  const name = getMcpToolMeta(procedure)?.name;
  return isExposedMcpTool(procedure) && name ? [name] : [];
});
