// The remy-id command table (cli/remy-id.ts runs it): one entry per operator command, with the
// script it runs, how the target runner hands it secrets, what it needs a checkout for, and its
// help. Help is written once, in `bun run …` form; cliCommand turns it into `remy-id …` in the
// binary. The scripts print the same help for `bun run <script> -- --help` (answerHelpOrVersion).
//
// Also the walk's gate: the walk (`setup` with no item) starts only on a target someone named with
// --target, or after a person types the target's name; a bare `setup` prints help. It never starts
// on the default environment because nothing said otherwise. Target names in the help come from
// the instance (remy-id.instance.json). No Bun-only APIs: tests load it.
import {
  DEFAULT_TARGET,
  DEPLOY_TARGETS,
  DEPLOY_TARGET_NAMES,
} from "../../src/lib/setup/deploy-targets";
import { OPTIONAL_STEPS } from "../setup/setup-walk-plan";
import { COMMAND_NAMES, COMMAND_SUMMARIES, INIT_SUMMARY } from "./remy-id-names";
import type { CommandName } from "./remy-id-names";
import { BINARY_NAME, COMPILED, cliCommand, cliVersion, versionLine } from "./runtime";
import type { CliScript } from "./runtime";
import { asksForHelp } from "./target-args";
import { instanceFilePath } from "./instance-file";

export { COMMAND_NAMES } from "./remy-id-names";
export type { CommandName } from "./remy-id-names";

export interface CommandSpec {
  readonly name: CommandName;
  /** One line for the command list. */
  readonly summary: string;
  /** The script it runs (cli/<script>.ts), with these arguments first. */
  readonly script: CliScript;
  readonly prefix: ReadonlyArray<string>;
  /**
   * How the target runner (cli/target.ts) runs it: with the target's secrets from the vault, or
   * without any (`bun run smoke`). Every command goes through the runner: `--target` picks.
   */
  readonly vault: boolean;
  /** Set when the command still needs a Remy ID checkout (it runs Void from source). */
  readonly checkout?: string;
  /** Its help, in `bun run …` form. */
  readonly help: ReadonlyArray<string>;
}

const TARGETS = DEPLOY_TARGET_NAMES.join(" or ");
const TARGET_OPTION = `  --target <name>        ${TARGETS} (${DEFAULT_TARGET.name} when absent)`;
/** Where a change is proven before the default environment: the instance's first other one. */
const TRIAL = DEPLOY_TARGET_NAMES.find((name) => !DEPLOY_TARGETS[name].isDefault);

export const COMMANDS: Readonly<Record<CommandName, CommandSpec>> = {
  preflight: {
    name: "preflight",
    summary: COMMAND_SUMMARIES.preflight,
    script: "preflight",
    prefix: [],
    vault: true,
    help: [
      "Usage: bun run preflight -- [options] --target <name>",
      "",
      "Checks, before the setup changes anything, that the Cloudflare token reaches every API the",
      "walk uses (Workers, D1, KV, Queues, Turnstile, the zone's DNS and routes, Email Sending), that",
      "the instance's zone is on the account and active, and that Email Sending is available. Each",
      "check is a harmless read: it changes nothing. A missing permission is named, with a link to",
      "Cloudflare's token form that fills in everything the walk needs. The walk and self-host run",
      "it first.",
      "",
      "Exits 0 when ready, 1 when not.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --json                 the report as JSON on stdout",
      "  --account <id>         the Cloudflare account, when the token can use more than one",
      "  --help, --version",
    ],
  },
  "self-host": {
    name: "self-host",
    summary: COMMAND_SUMMARIES["self-host"],
    script: "self-host",
    prefix: [],
    vault: true,
    help: [
      "Usage: bun run self-host -- [options] --target <name>",
      "",
      "Deploys a Remy ID release to your own Cloudflare account, from nothing to fully set up, with",
      "no checkout, Bun or Void: the release's Worker bundle (checked against its sha256), then every",
      "step of the walk through Cloudflare's API (D1, KV, queues, migrations, the Worker, its domain,",
      "Email Sending, the secrets, Turnstile, the optional providers, smoke). Run it again later to",
      "update: only new migrations run, the Worker's secrets and data stay. A release that drops what",
      "an older one reads names the release to install first.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --bundle <file>        deploy this bundle (its .sha256 beside it) instead of downloading",
      "                         this remy-id's release",
      "  --sha256 <hash>        the bundle's sha256, when no .sha256 file is beside it",
      "  --from <version>       the release a database that doesn't record one runs (an update past",
      "                         a release that drops something)",
      "  --onboard-email        onboard the address for Email Sending without asking (it adds DNS",
      "                         records under it)",
      "  --until <step>         stop after a step of the walk (store, vault-secrets, email, deploy,",
      "                         worker-secrets, turnstile, google, apple, mcp, smoke)",
      "  --admin <emails>       the staff list, comma-separated (asked for otherwise)",
      `  --with <steps>         the optional steps to set up, without asking: ${OPTIONAL_STEPS.join(", ")},`,
      "                         all or none",
      "  --without <steps>      the optional steps to skip",
      "  --show-secret          show a BETTER_AUTH_SECRET it makes, once (a terminal only)",
      "  --skip-preflight       don't check the Cloudflare token's permissions first",
      "  --account <id>         the Cloudflare account, when the token can use more than one",
      "  --help, --version",
    ],
  },
  setup: {
    name: "setup",
    summary: COMMAND_SUMMARIES.setup,
    script: "setup",
    prefix: [],
    vault: true,
    help: [
      "Usage: bun run setup [<item>] -- [options] --target <name>",
      "",
      "Sets up a Remy ID target, from nothing to fully set up, one item at a time. Each step looks",
      "first and skips what is done. Every item has an equally complete remove.",
      "",
      "The walk, every step in order (it pauses only where a person must act):",
      "  bun run setup -- --target <name> [--admin <emails>] [--with <steps> | --without <steps>]",
      "      Starts only on a target named with --target. Without it, a terminal asks you to type",
      "      the target's name, and a run with no terminal stops.",
      "",
      "One item:",
      "  bun run setup <item> -- [--wizard | --sync]",
      "      email, deploy, secrets, email-otp, turnstile, google, apple, mcp, app, smoke, selftest",
      "      (status: the same as bun run doctor)",
      "  bun run setup <item> -- --remove [--yes] [--keep-vault] [--keep-provider]",
      "  bun run setup -- --remove-all --target <name> [--yes] [--keep-data]",
      "      Every item's remove, newest first, then a check that nothing is left. Never a protected",
      "      environment.",
      "  bun run secrets:restore -- [NAME …]",
      "      Put values a remove took away back into the secrets store (the env store or Sigillo).",
      "",
      "Options:",
      TARGET_OPTION,
      "  --admin <emails>       the staff list, comma-separated (the walk asks for it otherwise)",
      `  --with <steps>         the optional steps to set up, without asking: ${OPTIONAL_STEPS.join(", ")},`,
      "                         all or none (the ones not named are skipped)",
      "  --without <steps>      the optional steps to skip; the others are still asked",
      "  --delete-empty-worker  delete a Worker that a failed first deploy left empty, without asking",
      "  --show-secret          show a BETTER_AUTH_SECRET the walk makes, once (a terminal only; the",
      "                         env store keeps it in .remy-id/<target>.env)",
      "  --skip-preflight       start the walk without checking the Cloudflare token's permissions",
      "                         first (bun run preflight)",
      "  --account <id>         the Cloudflare account, when the token can use more than one",
      "  --yes                  skip a remove's typed confirmation",
      "  --help, --version",
      "",
      "With no terminal (CI, an agent), a question no flag answered stops the run at once and names",
      "the flag that answers it.",
    ],
  },
  doctor: {
    name: "doctor",
    summary: COMMAND_SUMMARIES.doctor,
    script: "setup",
    prefix: ["status"],
    vault: true,
    help: [
      "Usage: bun run doctor -- --target <name>",
      "",
      "Compares the target's secrets store, its Worker and the live site, item by item, and names",
      "the next command to run. It changes nothing. It exits 1 while a required item is not ready.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --help, --version",
    ],
  },
  admin: {
    name: "admin",
    summary: COMMAND_SUMMARIES.admin,
    script: "admin",
    prefix: [],
    vault: true,
    // The full list comes from the capability table (cli/admin.ts prints it).
    help: [],
  },
  smoke: {
    name: "smoke",
    summary: COMMAND_SUMMARIES.smoke,
    script: "check-live",
    prefix: [],
    vault: false,
    help: [
      "Usage: bun run smoke -- --target <name>",
      "",
      "Checks the live target from outside: /health, discovery, the public config, the pages, the",
      "typed client, the closed doors and the MCP lock. It needs no secret and changes nothing.",
      "REMY_ID_URL=<origin> points it at a local dev server instead.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --help, --version",
    ],
  },
  "verify-security": {
    name: "verify-security",
    summary: COMMAND_SUMMARIES["verify-security"],
    script: "verify-security",
    prefix: [],
    vault: false,
    help: [
      "Usage: bun run verify-security -- [options] --target <name>",
      "",
      "Audits a live Remy ID target from outside: /health, OIDC discovery, Ed25519 JWKS, default-deny",
      "on MCP/Admin/oRPC/REST, forged-token rejection, enforced HTTP security headers (HSTS, nonce",
      "CSP, X-Frame-Options, nosniff, Permissions-Policy), and Turnstile on /sign-in.",
      "It needs no secret and changes nothing. Exits 0 when every check passes, 1 otherwise.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --url <origin>         audit a specific Remy ID origin instead of the target's host",
      "  --help, --version",
    ],
  },
  logs: {
    name: "logs",
    summary: COMMAND_SUMMARIES.logs,
    script: "logs",
    prefix: [],
    vault: true,
    help: [
      "Usage: bun run logs -- [options] --target <name>",
      "",
      "Reads the target's logs from Cloudflare Workers Logs, newest first. Logs are kept 7 days.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --since <time>         how far back: 30m, 6h, 2d (default 1h, at most 7d)",
      "  --event <name>         one event; a trailing * matches every event it starts",
      "  --level <level>        only lines of this level (log, warn, error)",
      "  --outcome <outcome>    only procedure calls with this outcome (success, failed)",
      "  --procedure <path>     only calls of this procedure (clients.update)",
      "  --limit <n>            at most n rows, 1 to 1000 (default 100)",
      "  --counts               how many of each event, instead of the lines",
      "  --all                  also Cloudflare's own invocation logs (they carry IPs and URLs)",
      "  --json                 rows as JSON",
      "  --help, --version",
    ],
  },
  deploy: {
    name: "deploy",
    summary: COMMAND_SUMMARIES.deploy,
    script: "deploy",
    prefix: [],
    vault: true,
    help: [
      "Usage: bun run deploy -- [options] --target <name>",
      "",
      "Looks up the target's D1 and KV by name, runs the gate (bun run check), deploys with",
      `\`void deploy\`, then runs smoke.${TRIAL ? ` Prove a change on ${TRIAL} first.` : ""}`,
      "In a Remy ID checkout it builds the Worker from source (Bun installed). Outside one it",
      "deploys this remy-id's release bundle through Cloudflare's API instead (no gate: the release",
      "ran it), running only the migrations the database hasn't run.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --delete-empty-worker  delete a Worker that a failed first deploy left empty, without asking",
      "  --bundle <file>        outside a checkout: deploy this bundle (its .sha256 beside it)",
      "  --from <version>       outside a checkout: the release an unrecorded database runs",
      "  --help, --version",
    ],
  },
  backup: {
    name: "backup",
    summary: COMMAND_SUMMARIES.backup,
    script: "backup",
    prefix: [],
    vault: true,
    help: [
      "Usage: bun run backup -- [--out <folder>] --target <name>",
      "",
      "Exports the target's D1 database (every account, session and app) to a timestamped .sql",
      "file, readable by you only, in .remy-id/backups/ beside the instance file. D1 holds other",
      'queries while it exports. Restoring: "Backups and restore" in /docs/run-your-own on your',
      "Remy ID (D1 Time Travel to any minute of the last 30 days, or this file).",
      "",
      "Options:",
      TARGET_OPTION,
      "  --out <folder>         write the file there instead",
      "  --help, --version",
    ],
  },
  remove: {
    name: "remove",
    summary: COMMAND_SUMMARIES.remove,
    script: "setup",
    prefix: ["--remove-all"],
    vault: true,
    help: [
      "Usage: bun run remove -- [--yes] [--keep-data] [--no-backup] --target <name>",
      "",
      "Removes a whole environment, every setup item newest first, then checks that nothing is",
      "left. Its D1 database is backed up to .remy-id/backups/ first. Never a protected",
      "environment. It asks you to type the environment's address.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --yes                  skip the typed confirmation",
      "  --keep-data            keep the D1 database (and skip the backup)",
      "  --no-backup            remove the data without backing it up first",
      "  --help, --version",
    ],
  },
  mcp: {
    name: "mcp",
    summary: COMMAND_SUMMARIES.mcp,
    script: "mcp",
    prefix: [],
    // It needs no secret: the MCP connector is a public client.
    vault: false,
    help: [
      "Usage: bun run mcp:connect -- [options] --target <name>",
      "",
      "Connects an MCP client to the target's MCP server, with nothing from the secrets store: the",
      "connector is a public client, and the person signs in as staff in the browser when it first",
      "connects. Prints Claude Code's own add command and what any other client needs (the URL, the",
      "client ID, no secret), or runs the command with --apply.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --apply                run `claude mcp add …` here (Claude Code installed)",
      "  --replace              with --apply: remove a server of the same name first",
      "  --name <name>          the server's name in Claude Code (the target's Worker name when absent)",
      "  --scope <scope>        Claude Code's scope: local, user or project",
      "  --json                 the command and the facts as JSON",
      "  --help, --version",
    ],
  },
};

export function isCommandName(name: string): name is CommandName {
  return (COMMAND_NAMES as ReadonlyArray<string>).includes(name);
}

/** `--version` asked for anywhere before a `--`. */
export function wantsVersion(args: ReadonlyArray<string>): boolean {
  const end = args.indexOf("--");
  return (end >= 0 ? args.slice(0, end) : args).includes("--version");
}

/** One command's help, as the person running this CLI types its commands. */
export function commandHelp(name: Exclude<CommandName, "admin">): string {
  return COMMANDS[name].help.map((line) => cliCommand(line)).join("\n");
}

/**
 * Prints a script's help (or the version) when its arguments ask for it, and says so: a script
 * calls it first, so `bun run logs -- --help` and `remy-id logs --help` print the same.
 */
export function answerHelpOrVersion(
  name: Exclude<CommandName, "admin">,
  args: ReadonlyArray<string>,
): boolean {
  if (asksForHelp(args)) {
    process.stdout.write(`${commandHelp(name)}\n`);
    return true;
  }
  if (wantsVersion(args)) {
    process.stdout.write(`${versionLine()}\n`);
    return true;
  }
  return false;
}

/** `remy-id` with no command, `remy-id --help`: the commands and how to pick a target. */
export function mainHelp(): string {
  const width = Math.max(...COMMAND_NAMES.map((name) => name.length));
  const usage = COMPILED
    ? `Usage: ${BINARY_NAME} <command> [options] [--target <name>]`
    : "Usage: bun run <command> -- [options] --target <name>   (or: bun cli/remy-id.ts <command> …)";
  return [
    `Remy ID ${cliVersion()}: set up, check and run a Remy ID identity provider.`,
    "",
    usage,
    "",
    "Commands:",
    ...(COMPILED ? [`  ${"init".padEnd(width)}  ${INIT_SUMMARY}`] : []),
    ...COMMAND_NAMES.map((name) => `  ${name.padEnd(width)}  ${COMMANDS[name].summary}`),
    "",
    `Every command takes --target <name> (${TARGETS}; ${DEFAULT_TARGET.name} when absent) and --help.`,
    `The instance: ${instanceFilePath()}${COMPILED ? " (another: --instance <path>)" : ""}.`,
    `${COMPILED ? `${BINARY_NAME} --version` : "--version"} prints the version and the commit it was built from.`,
  ].join("\n");
}

/** What a `setup` run with no item (the walk's shape) may do. */
export type WalkGate =
  | { readonly kind: "walk" }
  | { readonly kind: "help" }
  | { readonly kind: "ask" }
  | { readonly kind: "refuse"; readonly message: string };

/** True when `setup`'s arguments (with --target taken out) start the walk: no item, no remove-all. */
export function isWalk(args: ReadonlyArray<string>): boolean {
  const first = args[0];
  return (first === undefined || first.startsWith("--")) && !args.includes("--remove-all");
}

/**
 * The walk's gate. `named`: --target named the target. `canAsk`: a terminal to ask in. Bare (no
 * argument at all, no target named): help. A named target: the walk. Otherwise a person types the
 * target's name first, and a run with no terminal is refused at once, naming the flag.
 */
export function walkGate(
  args: ReadonlyArray<string>,
  named: boolean,
  canAsk: boolean,
  target: string,
): WalkGate {
  if (named) {
    return { kind: "walk" };
  }
  if (args.length === 0) {
    return { kind: "help" };
  }
  if (canAsk) {
    return { kind: "ask" };
  }
  return {
    kind: "refuse",
    message: cliCommand(
      `The walk sets up a whole target, so it starts only on a target you name. Nothing ran. Name it with --target, for example: bun run setup -- --target ${target}`,
    ),
  };
}
