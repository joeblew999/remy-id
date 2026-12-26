// `bun run admin <area> <action> [args]` — the admin CLI, aligned with the Web admin (/admin/*) and MCP.
// Every command calls the same typed oRPC procedure as the Web page (cli/admin-commands.ts) with the
// same staff check; capabilities, labels and status words come from src/lib/admin-catalog.ts.
//
//   bun run admin                                   # help, generated from the capability table
//   bun run admin login [--no-browser]              # sign in as yourself, in the browser (OIDC)
//   bun run admin clients list [--json]
//   bun run admin audit list --outcome failure --url http://localhost:5174
//
// Target: --url, else REMY_ID_URL, else the target the runner picked (production, or
// `bun run admin -- … --target staging`; cli/target.ts).
//
// Who the commands act as (cli/_lib.ts adminAuth): the person signed in with `login`, through Remy
// ID's own OpenID Connect with the target's command-line client (`<worker>-cli`, setup item `cli`;
// cli/sign-in.ts): their own staff scopes, named in the audit log. Their tokens stay in the sign-in
// file, `.remy-id/<target>.sign-in.json` beside the instance file (0600), and are refreshed as
// needed. Without a sign-in, requests are signed with the target's BETTER_AUTH_SECRET, which the
// runner hands over from the secrets store (src/lib/admin-signature.ts), and act as the first
// ADMIN_EMAILS entry: that path is for automation (the walk before the client exists, CI).
import { ADMIN_AREAS, ADMIN_CAPABILITIES } from "../src/lib/admin-catalog";
import { capabilityAccess } from "../src/lib/capability-access";
import { DEPLOY_TARGET_NAMES } from "../src/lib/deploy-targets";
import { rpcErrorMessage } from "../src/lib/rpc-errors";
import { adminRpc, adminRpcLink, remyIdOrigin, say, stop } from "./_lib";
import { ADMIN_CLI_ACTIONS, isUsageError } from "./admin-commands";
import {
  buildContractCommands,
  buildContractInput,
  formatContractCommandHelp,
  invokeContractProcedure,
  matchContractCommand,
} from "./contract-cli";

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
const baseUrl = (flags.get("url")?.at(-1) ?? remyIdOrigin()).replace(/\/$/, "");
const origin = new URL(baseUrl).origin;

function printHelp() {
  say("Remy ID admin CLI — same capabilities, labels and data as the Web admin and MCP.");
  say(
    `Target: ${origin}  (bun run admin -- … --target <name> for another environment: ${DEPLOY_TARGET_NAMES.join(", ")}; --url for a local dev server)\n`,
  );
  say("Auth:");
  say("  bun run admin whoami");
  say("      Show who the commands act as");
  say(
    "  Commands are signed with the target's BETTER_AUTH_SECRET and act as the first ADMIN_EMAILS entry.\n",
  );
  for (const area of ADMIN_AREAS) {
    say(`${area.label} — ${area.description}`);
    for (const cap of ADMIN_CAPABILITIES.filter((c) => c.area === area.id)) {
      const tool = capabilityAccess(cap).mcp;
      const mcp = tool ? `  [MCP: ${tool}]` : "";
      say(`  ${cap.cli}${cap.args ? ` ${cap.args}` : ""}`);
      say(`      ${cap.label}${mcp}`);
    }
    say("");
  }
  say("Add --json to any command for the raw procedure output (same JSON as the MCP tools).");
}

async function whoami() {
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
  const [area, action, ...args] = positionals;
  const contractCommands = buildContractCommands();
  const matchedContract = matchContractCommand(positionals, contractCommands);

  if (flags.has("help") && matchedContract) {
    say(formatContractCommandHelp(matchedContract.command));
    return;
  }
  if (!area || area === "help" || flags.has("help")) {
    printHelp();
    return;
  }
  if (area === "whoami") {
    await whoami();
    return;
  }
  const command = ADMIN_CLI_ACTIONS[`${area} ${action ?? ""}`];
  if (!command && !matchedContract) {
    printHelp();
    stop(`Unknown command: ${[area, action].filter(Boolean).join(" ")}`);
  }
  // Always say which deployment is being changed (stderr, so --json output stays clean).
  process.stderr.write(`→ ${origin}\n`);
  const rpc = adminRpc(origin);
  try {
    if (command) {
      await command.run({ rpc, args, flags, json: flags.has("json"), print: say });
      return;
    }
    if (matchedContract) {
      const built = buildContractInput(matchedContract.command, matchedContract.rest, flags);
      if (!built.ok) {
        stop(`${built.error}\n\n${formatContractCommandHelp(matchedContract.command)}`);
      }
      const jsonOut = await invokeContractProcedure(
        adminRpcLink(origin),
        matchedContract.command.path,
        built.input,
      );
      say(jsonOut);
    }
  } catch (error) {
    if (isUsageError(error)) {
      stop(error.message);
    }
    stop(rpcErrorMessage(error));
  }
}

await main();
