// `bun run mcp:connect` (`remy-id mcp connect`): connects an MCP client to a target's /api/mcp with
// nothing from the secrets store (the runner gives it none: `--no-vault`). It prints Claude Code's
// own add command and the facts any other client needs (cli/mcp-connect.ts), or runs the command
// with --apply. remy-id-mcp is a public client: the person signs in as staff in the browser when
// the client first connects, and Remy ID asks them to allow the connector's permissions.
import { MCP_CLIENT_DETAIL } from "../server/lib/setup/setup-spec";
import { cliSite, remyIdOrigin, say, stop, targetCmd, targetRpc } from "./lib/_lib";
import {
  isClaudeCodeScope,
  mcpConnectPlan,
  serverNameProblem,
  shellLine,
} from "./setup/mcp-connect";
import { answerHelpOrVersion } from "./lib/remy-id-commands";

function flagValue(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

/** Runs words with the terminal attached; its exit code (null when the program isn't there). */
function runAttached(words: ReadonlyArray<string>): number | null {
  if (Bun.which(words[0] ?? "") === null) {
    return null;
  }
  return Bun.spawnSync([...words], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
    .exitCode;
}

/** The live client's state, from setup.status's short view (no sign-in needed); null if unknown. */
async function liveClientState(): Promise<string | null> {
  try {
    const status = await targetRpc(remyIdOrigin()).setup.status({});
    return status.mcp.clientState;
  } catch {
    return null;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const [sub] = args.filter((arg) => !arg.startsWith("--"));
  if (answerHelpOrVersion("setup", args)) {
    return;
  }
  if (sub !== "connect") {
    answerHelpOrVersion("setup", ["--help"]);
    if (sub !== undefined) {
      stop(`Unknown mcp command: ${sub}. Use: bun run mcp:connect`);
    }
    return;
  }
  const name = flagValue(args, "--name");
  const nameProblem = name === undefined ? null : serverNameProblem(name);
  if (nameProblem) {
    stop(nameProblem);
  }
  const scope = flagValue(args, "--scope");
  if (scope !== undefined && !isClaudeCodeScope(scope)) {
    stop(`--scope takes local, user or project (Claude Code's scopes): ${scope}`);
  }
  const site = cliSite();
  const plan = mcpConnectPlan(site, {
    ...(name ? { name } : null),
    ...(scope ? { scope } : null),
  });
  if (args.includes("--json")) {
    process.stdout.write(
      `${JSON.stringify({ name: plan.name, add: plan.add, facts: Object.fromEntries(plan.facts) }, null, 2)}\n`,
    );
    return;
  }

  say(
    `\nMCP for ${site.target.name} (${remyIdOrigin()}): nothing from the secrets store is needed.`,
  );
  const state = await liveClientState();
  if (state === null) {
    say(`warn could not ask ${remyIdOrigin()} about its MCP client; connecting may still work`);
  } else if (state !== "ok") {
    const detail = Object.entries(MCP_CLIENT_DETAIL).find(([key]) => key === state)?.[1];
    say(`warn ${detail ?? state}`);
    say(`     A member of staff sets it up with: ${targetCmd("bun run setup mcp")}`);
  }

  if (!args.includes("--apply")) {
    say("\nClaude Code:");
    say(`  ${shellLine(plan.add)}`);
    say(`  (or run: ${targetCmd("bun run mcp:connect -- --apply")})`);
    say("\nClaude (claude.ai and desktop): Settings → Connectors → Add custom connector, with the");
    say("URL below and, under Advanced, the client ID (client secret left blank).");
    say("\nAny MCP client:");
    const width = Math.max(...plan.facts.map(([label]) => label.length));
    for (const [label, value] of plan.facts) {
      say(`  ${label.padEnd(width)}  ${value}`);
    }
    say("\nThe first time it connects, sign in as staff in the browser and allow its permissions.");
    return;
  }

  if (args.includes("--replace")) {
    // A server of the same name (an older connection, maybe with a secret) goes first.
    const removed = runAttached(plan.remove);
    say(
      removed === 0
        ? `ok   removed Claude Code's "${plan.name}"`
        : `--   no "${plan.name}" to remove`,
    );
  }
  say(`\n$ ${shellLine(plan.add)}`);
  const code = runAttached(plan.add);
  if (code === null) {
    stop(
      `Claude Code's \`claude\` command is not on this computer's PATH. Install Claude Code, or run the command above where it is.`,
    );
  }
  if (code !== 0) {
    stop(
      `\`claude mcp add\` exited ${code}. If "${plan.name}" is already there, add --replace: ${targetCmd("bun run mcp:connect -- --apply --replace")}`,
    );
  }
  say(
    `\nok   Claude Code has "${plan.name}". In Claude Code, run /mcp and choose it to sign in as staff.`,
  );
}

await main();
