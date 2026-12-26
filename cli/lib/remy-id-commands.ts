// The 5 remy-id operator commands (cli/remy-id.ts runs them): one entry per command, with the
// script it runs, how the target runner hands it secrets, and its help. Help is written once in
// `bun run …` form; cliCommand turns it into `remy-id …` in the binary.
//
// Also the walk's gate: the walk (`setup` with no item) starts only on a target someone named with
// --target, or after a person types the target's name; a bare `setup` prints help. No Bun-only APIs.
import {
  DEFAULT_TARGET,
  DEPLOY_TARGETS,
  DEPLOY_TARGET_NAMES,
} from "../../src/lib/setup/deploy-targets";
import { OPTIONAL_STEPS } from "../setup/setup-walk-plan";
import { instanceFilePath } from "./instance-file";
import { COMMAND_NAMES, COMMAND_SUMMARIES } from "./remy-id-names";
import type { CommandName } from "./remy-id-names";
import { BINARY_NAME, COMPILED, cliCommand, cliVersion, versionLine } from "./runtime";
import type { CliScript } from "./runtime";
import { asksForHelp } from "./target-args";

export { COMMAND_NAMES } from "./remy-id-names";
export type { CommandName } from "./remy-id-names";

export interface CommandSpec {
  readonly name: CommandName;
  readonly summary: string;
  readonly script: CliScript;
  readonly prefix: ReadonlyArray<string>;
  readonly vault: boolean;
  readonly checkout?: string;
  readonly help: ReadonlyArray<string>;
}

const TARGETS = DEPLOY_TARGET_NAMES.join(" or ");
const TARGET_OPTION = `  --target <name>        ${TARGETS} (${DEFAULT_TARGET.name} when absent)`;
const TRIAL = DEPLOY_TARGET_NAMES.find((name) => !DEPLOY_TARGETS[name].isDefault);

export const COMMANDS: Readonly<Record<CommandName, CommandSpec>> = {
  setup: {
    name: "setup",
    summary: COMMAND_SUMMARIES.setup,
    script: "setup",
    prefix: [],
    vault: true,
    help: [
      "Usage: bun run setup [<item>] -- [options] --target <name>",
      "",
      "Sets up a Remy ID target from nothing (auto-creating remy-id.instance.json when --domain is",
      "given), or configures/removes one item. Done steps are skipped.",
      "",
      "Examples:",
      "  bun run setup -- --target staging                     walk every setup step",
      "  bun run setup google -- --target staging              configure one item (email, secrets, turnstile, google, apple, mcp, app)",
      "  bun run setup status -- --target staging              deep Cloudflare & vault drift report",
      "  bun run setup -- --remove-all --target staging        tear down an unprotected environment",
      "",
      "Options:",
      TARGET_OPTION,
      "  --admin <emails>       staff emails, comma-separated",
      `  --with <steps>         optional steps to enable: ${OPTIONAL_STEPS.join(", ")}, all, or none`,
      "  --without <steps>      optional steps to skip",
      "  --yes                  skip confirmation prompts",
      "  --help, --version",
    ],
  },
  status: {
    name: "status",
    summary: COMMAND_SUMMARIES.status,
    script: "status",
    prefix: [],
    vault: false,
    help: [
      "Usage: bun run status -- [options] --target <name>",
      "",
      "Checks a live Remy ID target from outside (needs no secrets): /health, public pages, OIDC",
      "discovery, Ed25519 JWKS, default-deny on MCP/Admin/oRPC/REST, forged-token rejection,",
      "enforced HTTP security headers (HSTS, nonce CSP, X-Frame-Options, nosniff, Permissions-Policy),",
      "and Turnstile on /sign-in. Exits 0 when every check passes, 1 otherwise.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --url <origin>         check a specific Remy ID origin instead of the target's host",
      "  --help, --version",
    ],
  },
  admin: {
    name: "admin",
    summary: COMMAND_SUMMARIES.admin,
    script: "admin",
    prefix: [],
    vault: true,
    help: [],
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
      `Runs the gate, deploys the Worker, syncs any missing secrets, and checks live status.${TRIAL ? ` Stage on ${TRIAL} first.` : ""}`,
      "Inside a checkout it builds from source; outside one it deploys the release bundle via Cloudflare's API.",
      "",
      "Options:",
      TARGET_OPTION,
      "  --delete-empty-worker  delete a half-created empty Worker without asking",
      "  --bundle <file>        outside a checkout: deploy a specific release bundle",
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
      "Reads the target's Cloudflare Workers Logs, newest first (kept 7 days).",
      "",
      "Options:",
      TARGET_OPTION,
      "  --since <time>         how far back: 30m, 6h, 2d (default 1h, max 7d)",
      "  --level <level>        filter by level (log, warn, error)",
      "  --outcome <outcome>    filter by procedure outcome (success, failed)",
      "  --limit <n>            max rows (default 100)",
      "  --json                 output rows as JSON",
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

/** Prints a script's help (or version) when its arguments ask for it. */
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

/** `remy-id` with no command, `remy-id --help`: the 5 commands. */
export function mainHelp(): string {
  const width = Math.max(...COMMAND_NAMES.map((name) => name.length));
  const usage = COMPILED
    ? `Usage: ${BINARY_NAME} <command> [options] [--target <name>]`
    : "Usage: bun run <command> -- [options] --target <name>   (or: bun cli/remy-id.ts <command> …)";
  return [
    `Remy ID ${cliVersion()} — shared passwordless identity provider on Cloudflare Workers.`,
    "",
    usage,
    "",
    "Commands:",
    ...COMMAND_NAMES.map((name) => `  ${name.padEnd(width)}  ${COMMANDS[name].summary}`),
    "",
    `Every command accepts --target <name> (${TARGETS}; ${DEFAULT_TARGET.name} when absent) and --help.`,
    `Instance: ${instanceFilePath()}${COMPILED ? " (another: --instance <path>)" : ""}.`,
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
 * The walk's gate. Bare (no argument, no target): help. Named target: walk.
 * Otherwise ask in a terminal, or refuse unattended naming `--target`.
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
