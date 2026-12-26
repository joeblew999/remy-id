// Who may call each oRPC procedure (plans/scopes.md), declared on the contract next to its schemas:
//   oc.meta(requires("clients:read", { name: "clients_list", title, description }))  // admin + MCP tool
//   oc.meta(requires("clients:write"))                                               // never on MCP
//   oc.meta(anonymous())                                                             // anyone
// The `authorize` middleware (src/app/rpc.ts) enforces the rule on every call (a procedure without
// one is refused), MCP exposure and the admin catalog's access columns derive from it, and
// tests/unity.test.ts fails on a procedure that has none. Scope names, kinds and MCP hints come from
// src/lib/scopes.ts.
import { defineMeta } from "@orpc/contract";
import type { AnyMetaPlugin, Meta } from "@orpc/contract";
import { mcp } from "@orpc/mcp";
import { SCOPES, annotationsFor } from "../lib/admin/scopes";
import type { BearerScope, NonBearerScope, Scope, ScopeKind } from "../lib/admin/scopes";

/**
 * What a write or destructive procedure's audit row names as its target (plans/void-follow-ups.md
 * item 2), declared next to its access rule: `.meta(requires("clients:write"), audits({ input: "clientId" }))`.
 * The audit door (src/app/rpc.ts) reads only this field, never the rest of the input, and
 * tests/audit-door.test.ts fails on a write procedure without one.
 */
export type AuditTarget =
  /** The id in this input field; when the input leaves it out, the output's field of that name. */
  | { input: string }
  /** Always this name: the procedure changes one fixed thing (a table, a switch). */
  | { fixed: string }
  /** The caller's own user id (account procedures that name nothing else). */
  | { self: true };

const AUDIT_META = "remy/audit";

export const [audits, getAuditTarget] = defineMeta<typeof AUDIT_META, AuditTarget>(
  AUDIT_META,
  (incoming) => incoming,
);

export type AccessRule =
  /** Anyone may call it; a caller holding `fullView` gets the fuller answer. */
  | { kind: "anonymous"; fullView?: Scope }
  /** Only a caller holding `scope` (src/lib/access.ts says who holds what). */
  | { kind: "scope"; scope: Scope };

const ACCESS_META = "remy/access";

export const [accessMeta, getAccessRule] = defineMeta<typeof ACCESS_META, AccessRule>(
  ACCESS_META,
  (incoming) => incoming,
);

/** How an MCP tool introduces itself; its hints come from the scope's kind, never by hand. */
export interface ToolText {
  name: string;
  title: string;
  description: string;
}

/** One meta plugin that applies several (oRPC's `.meta(...)` takes them one by one). */
function together(plugins: ReadonlyArray<AnyMetaPlugin>): AnyMetaPlugin {
  return {
    name: ACCESS_META,
    init: (meta: Meta) =>
      plugins.reduce((current, plugin) => plugin.init?.(current) ?? current, meta),
  };
}

function withTool(rule: AccessRule, kind: ScopeKind, tool: ToolText | undefined): AnyMetaPlugin {
  const plugins: Array<AnyMetaPlugin> = [accessMeta(rule)];
  if (tool) {
    plugins.push(mcp.tool({ ...tool, annotations: annotationsFor(kind) }));
  }
  return together(plugins);
}

/**
 * Only callers holding `scope`. A scope an MCP token may carry needs the tool's name and words (it
 * becomes that tool); a scope that never rides on a token can't have one.
 */
export function requires(scope: BearerScope, tool: ToolText): AnyMetaPlugin;
export function requires(scope: NonBearerScope): AnyMetaPlugin;
export function requires(scope: Scope, tool?: ToolText): AnyMetaPlugin {
  return withTool({ kind: "scope", scope }, SCOPES[scope].kind, tool);
}

/**
 * Anyone may call it. With `fullView`, a caller holding that scope gets the fuller answer, and
 * when it is a token scope the procedure is also that tool (read-only) for tokens that carry it.
 */
export function anonymous(): AnyMetaPlugin;
export function anonymous(options: { fullView: BearerScope; tool: ToolText }): AnyMetaPlugin;
export function anonymous(options: { fullView: NonBearerScope }): AnyMetaPlugin;
export function anonymous(options: { fullView?: Scope; tool?: ToolText } = {}): AnyMetaPlugin {
  const rule: AccessRule = options.fullView
    ? { kind: "anonymous", fullView: options.fullView }
    : { kind: "anonymous" };
  return withTool(rule, "read", options.tool);
}
