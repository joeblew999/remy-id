// What `bun run mcp:connect` (`remy-id mcp connect`) tells an MCP client, for one target: Claude
// Code's own add command, and the facts any other client needs. remy-id-mcp is a public client
// (plans/product.md stage 8): PKCE and staff sign-in, no secret, so nothing here comes from the
// secrets store. Pure: cli/mcp.ts prints it or runs the command; tests read it directly.
import {
  REMY_ID_MCP_CALLBACK_PORT,
  REMY_ID_MCP_CLIENT_ID,
  REMY_ID_MCP_REDIRECT_URIS,
  claudeCodeArgs,
} from "../../server/lib/setup/setup-spec";
import type { RemyIdSite } from "../../server/lib/setup/setup-spec";

/** Claude Code's `--scope` values. */
export const CLAUDE_CODE_SCOPES = ["local", "user", "project"] as const;
export type ClaudeCodeScope = (typeof CLAUDE_CODE_SCOPES)[number];

export function isClaudeCodeScope(value: string): value is ClaudeCodeScope {
  return (CLAUDE_CODE_SCOPES as ReadonlyArray<string>).includes(value);
}

/** A server name Claude Code takes (letters, digits, `-` and `_`). */
const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export interface McpConnectOptions {
  /** The server's name in Claude Code (the Worker's by default, so targets sit side by side). */
  readonly name?: string;
  readonly scope?: ClaudeCodeScope;
}

export interface McpConnectPlan {
  /** The server's name in Claude Code. */
  readonly name: string;
  /** `claude mcp add …`, as words to run. */
  readonly add: ReadonlyArray<string>;
  /** `claude mcp remove …` (for --replace), as words to run. */
  readonly remove: ReadonlyArray<string>;
  /** The facts any MCP client needs, as label and value. */
  readonly facts: ReadonlyArray<readonly [string, string]>;
}

/** Why `name` can't be a Claude Code server name, or null. */
export function serverNameProblem(name: string): string | null {
  return SERVER_NAME.test(name)
    ? null
    : `--name takes letters, digits, - and _ (at most 64): ${name}`;
}

/** The plan for one target. */
export function mcpConnectPlan(site: RemyIdSite, options: McpConnectOptions = {}): McpConnectPlan {
  const name = options.name ?? site.target.worker;
  return {
    name,
    add: claudeCodeArgs(site.target, { name, scope: options.scope }),
    remove: ["claude", "mcp", "remove", ...(options.scope ? ["--scope", options.scope] : []), name],
    facts: [
      ["MCP server URL", site.mcpUrl],
      ["OAuth discovery", site.mcpMetadataUrl],
      ["Client ID", REMY_ID_MCP_CLIENT_ID],
      ["Client secret", "none (a public client: leave it blank)"],
      ["Callback port", String(REMY_ID_MCP_CALLBACK_PORT)],
      ["Redirect URIs", REMY_ID_MCP_REDIRECT_URIS.join(" ")],
      ["Who can sign in", "staff only"],
    ],
  };
}

/** Words as a shell line (each quoted only when it has to be). */
export function shellLine(words: ReadonlyArray<string>): string {
  return words
    .map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`))
    .join(" ");
}
