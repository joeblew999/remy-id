// `bun run admin <area> <action> [args]` — contract-driven admin CLI, aligned with Web (/admin/*)
// and MCP (/api/mcp). Every command is derived from `server/contract/` via `cli/contract-cli.ts`.
//
//   bun run admin                                   # help, generated from the capability table
//   bun run admin whoami                            # show who signed CLI commands act as
//   bun run admin -- clients list [--all] [--json]
//   bun run admin -- clients list --help            # flags & types straight from Zod schema
//   bun run admin -- audit list --outcome failure --url http://localhost:5174
import { ADMIN_AREAS, ADMIN_CAPABILITIES } from "../server/lib/admin/admin-catalog";
import { capabilityAccess } from "../server/lib/admin/capability-access";
import { DEPLOY_TARGET_NAMES } from "../server/lib/setup/deploy-targets";
import { rpcErrorMessage } from "../server/lib/shared/rpc-errors";
import { adminRpc, adminRpcLink, remyIdOrigin, say, stop } from "./lib/_lib";
import { cliCommand } from "./lib/runtime";
import {
  buildContractCommands,
  buildContractInput,
  formatContractCommandHelp,
  formatContractCommandSignature,
  invokeContractProcedure,
  linkCaller,
  matchContractCommand,
} from "./contract-cli";
import type { ContractCommand } from "./contract-cli";

function parseArgv(argv: Array<string>) {
  const positionals: Array<string> = [];
  const flags = new Map<string, Array<string>>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const [rawName, inline] = arg.slice(2).split(/=(.*)/s, 2);
    const next = argv[i + 1];
    let value = inline;
    if (value === undefined) {
      value = next !== undefined && !next.startsWith("--") ? next : "true";
      if (value === next) {
        i++;
      }
    }
    flags.set(rawName, [...(flags.get(rawName) ?? []), value]);
  }
  return { positionals, flags };
}

const { positionals, flags } = parseArgv(process.argv.slice(2));
const explicitUrl = flags.get("url")?.at(-1);
function resolveOrigin(): string {
  const raw = (explicitUrl ?? remyIdOrigin()).replace(/\/$/, "");
  return new URL(raw).origin;
}

function printHelp(contractCommands: ReadonlyMap<string, ContractCommand>) {
  const origin = resolveOrigin();
  say("Remy ID admin CLI — auto-generated from the oRPC contract (same as Web admin & MCP).");
  say(
    cliCommand(
      `Target: ${origin}  (bun run admin -- … --target <name> for another environment: ${DEPLOY_TARGET_NAMES.join(", ")}; --url for a local dev server)\n`,
    ),
  );
  say("Auth:");
  say(cliCommand("  bun run admin whoami"));
  say("      Show who the commands act as");
  say(
    "  Commands are signed with the target's BETTER_AUTH_SECRET and act as the first ADMIN_EMAILS entry.\n",
  );
  for (const area of ADMIN_AREAS) {
    say(`${area.label} — ${area.description}`);
    for (const cap of ADMIN_CAPABILITIES.filter((c) => c.area === area.id)) {
      const tool = capabilityAccess(cap).mcp;
      const mcp = tool ? `  [MCP: ${tool}]` : "";
      let line = cliCommand(`${cap.cli}${cap.args ? ` ${cap.args}` : ""}`);
      if (cap.cli.startsWith("bun run admin ")) {
        const sub = cap.cli.slice("bun run admin ".length).trim();
        const cmd = contractCommands.get(sub) ?? contractCommands.get(cap.rpc);
        if (cmd) {
          line = formatContractCommandSignature(cmd);
        }
      }
      say(`  ${line}`);
      say(`      ${cap.label}${mcp}`);
    }
    say("");
  }
  say("Pass --help to any command for its schema-derived flags, or --all to follow pagination.");
}

async function whoami() {
  const origin = resolveOrigin();
  const me = await adminRpc(origin)
    .account.me({})
    .catch((error: unknown) =>
      stop(`Could not ask ${origin} who you are: ${rpcErrorMessage(error)}`),
    );
  say(
    `Signed CLI on ${origin}: acting as ${me.actingAs ?? "the first ADMIN_EMAILS entry"} (${me.scopes.length} permissions).`,
  );
}

async function main() {
  const [area] = positionals;
  const contractCommands = buildContractCommands();
  const matched = matchContractCommand(positionals, contractCommands);

  if (flags.has("help") && matched) {
    say(formatContractCommandHelp(matched.command));
    return;
  }
  if (!area || area === "help" || flags.has("help")) {
    printHelp(contractCommands);
    return;
  }
  if (area === "whoami") {
    await whoami();
    return;
  }
  if (!matched) {
    printHelp(contractCommands);
    stop(`Unknown command: ${positionals.join(" ")}`);
  }
  const built = buildContractInput(matched.command, matched.rest, flags);
  if (!built.ok) {
    stop(`${built.error}\n\n${formatContractCommandHelp(matched.command)}`);
  }
  // Always say which deployment is being changed (stderr, so stdout stays clean JSON).
  const origin = resolveOrigin();
  process.stderr.write(`→ ${origin}\n`);
  try {
    const out = await invokeContractProcedure(
      linkCaller(adminRpcLink(origin)),
      matched.command.path,
      built.input,
      { all: flags.has("all") },
    );
    say(out);
  } catch (error) {
    stop(rpcErrorMessage(error));
  }
}

await main();
