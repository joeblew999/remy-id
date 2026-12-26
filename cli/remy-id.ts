// `remy-id`: the one Remy ID command, built into a standalone binary per OS (cli/build-cli.ts;
// releases carry it) and runnable from the checkout as `bun cli/remy-id.ts`. Its commands are the
// operator scripts package.json runs (cli/remy-id-commands.ts): preflight, self-host, setup, doctor,
// admin, smoke, logs, deploy, backup, remove.
//
//   remy-id                         help (so does --help, and `<command> --help`)
//   remy-id --version               the version and the commit it was built from
//   remy-id init --domain <domain>  a starter remy-id.instance.json (cli/instance-init.ts)
//   remy-id <command> [args] [--target <name>] [--instance <path>]
//
// The instance is the operator's own remy-id.instance.json, found at run time before anything reads
// it (cli/instance-file.ts): `--instance`, REMY_ID_INSTANCE, the current folder or a parent, else a
// checkout's. So this file imports nothing that reads the instance until it is found: the rest
// loads once it is (loadCommands).
//
// A command goes through the target runner (cli/target.ts) exactly as its package.json script
// does: `--target` picks the target, the shell's target values are dropped, and the target's
// secrets come from Sigillo or fnox. The runner then runs this program again as `remy-id internal
// <script> …`, which loads the script in this process: the binary carries every module, and never
// needs Bun or a checkout to run one. Inside a checkout the Worker's steps run Void from source
// (deploy, `void secret`, `void email`, `void db execute`); outside one they go straight through
// Cloudflare's API with the release's Worker bundle (cli/bundle-deploy.ts).
//
// Help and the version never reach a vault. Neither does a bare `setup`: it prints help, and the
// walk refuses to start, before the runner, when no target was named and no terminal can ask.
import { installInstance } from "./lib/instance-file";
import { COMMAND_NAMES, COMMAND_SUMMARIES } from "./lib/remy-id-names";
import type { CommandName } from "./lib/remy-id-names";
import {
  BINARY_NAME,
  COMPILED,
  INTERNAL_COMMAND,
  checkoutProblem,
  checkoutRoot,
  cliVersion,
  interactive,
  isCliScript,
  selfCommand,
  versionLine,
} from "./lib/runtime";
import type { CliScript } from "./lib/runtime";

/** The modules that read the instance, loaded once it is found. */
async function loadCommands() {
  const [commands, args] = await Promise.all([
    import("./lib/remy-id-commands"),
    import("./lib/target-args"),
  ]);
  return { ...commands, asksForHelp: args.asksForHelp, pickTarget: args.pickTarget };
}
type Commands = Awaited<ReturnType<typeof loadCommands>>;

/**
 * Each script, loaded and run in this process. Most run on import (top-level `await main()`); the
 * ones other modules import for their functions export a main instead.
 */
const SCRIPTS: Readonly<Record<CliScript, () => Promise<void>>> = {
  admin: async () => {
    await import("./admin");
  },
  backup: async () => (await import("./backup")).backupMain(),
  deploy: async () => (await import("./deploy")).deployMain(),
  "email-setup": async () => {
    await import("./setup/email-setup");
  },
  logs: async () => {
    await import("./logs");
  },
  mcp: async () => {
    await import("./mcp");
  },
  preflight: async () => (await import("./cloudflare/preflight")).preflightMain(),
  "secrets-restore": async () => {
    await import("./setup/secrets-restore");
  },
  setup: async () => {
    await import("./setup");
  },
  "setup-app": async () => {
    await import("./setup/setup-app");
  },
  "setup-apple": async () => {
    await import("./setup/setup-apple");
  },
  "setup-google": async () => {
    await import("./setup/setup-google");
  },
  "setup-secrets": async () => {
    await import("./setup/setup-secrets");
  },
  "setup-turnstile": async () => {
    await import("./setup/setup-turnstile");
  },
  status: async () => {
    await import("./status");
  },
};

function out(text: string) {
  process.stdout.write(`${text}\n`);
}

function fail(message: string, code = 2): never {
  process.stderr.write(`\n${message}\n`);
  process.exit(code);
}

/** `remy-id internal <script> [args]`: the script in this process, with `args` as its own. */
async function runScript(script: string | undefined, args: ReadonlyArray<string>) {
  if (script === undefined || !isCliScript(script)) {
    fail(`${BINARY_NAME} ${INTERNAL_COMMAND} runs one of: ${Object.keys(SCRIPTS).join(", ")}`);
  }
  // Scripts read their arguments from process.argv after the program and its file.
  process.argv.splice(2, process.argv.length - 2, ...args);
  await SCRIPTS[script]();
}

/** `<command> --help`: printed here, without the runner (no vault, no secret). */
async function printHelp(c: Commands, name: CommandName, args: ReadonlyArray<string>) {
  if (name !== "admin") {
    out(c.commandHelp(name));
    return;
  }
  // The admin CLI's help is its capability table, for the target --target names (no secret).
  const pick = c.pickTarget(args);
  if ("error" in pick) {
    fail(pick.error);
  }
  process.env.REMY_ID_TARGET = pick.target.name;
  await runScript(
    "admin",
    pick.rest.map((arg) => (arg === "-h" ? "--help" : arg)),
  );
}

/** Refuses what can't run before anything reaches a vault: no checkout, or a walk nobody named. */
function preflight(c: Commands, name: CommandName, args: ReadonlyArray<string>) {
  const spec = c.COMMANDS[name];
  if (spec.checkout && !checkoutRoot()) {
    fail(checkoutProblem(spec.checkout));
  }
  if (name === "setup") {
    const pick = c.pickTarget(args);
    if ("error" in pick) {
      fail(pick.error);
    }
    if (c.isWalk(pick.rest)) {
      const gate = c.walkGate(pick.rest, pick.explicit, interactive(), pick.target.name);
      if (gate.kind === "help") {
        out(c.commandHelp("setup"));
        process.exit(0);
      }
      if (gate.kind === "refuse") {
        fail(gate.message);
      }
    }
  }
}

/**
 * Help with no instance found: the commands, and exactly how to make an instance file (the help
 * that names environments needs one).
 */
function helpWithoutInstance(missing: string): string {
  const width = Math.max(...COMMAND_NAMES.map((name) => name.length));
  return [
    `Remy ID ${cliVersion()} — shared passwordless identity provider on Cloudflare Workers.`,
    "",
    `Usage: ${BINARY_NAME} <command> [options] [--target <name>] [--instance <path>]`,
    "",
    "Commands:",
    ...COMMAND_NAMES.map((name) => `  ${name.padEnd(width)}  ${COMMAND_SUMMARIES[name]}`),
    "",
    missing,
  ].join("\n");
}

/** Splits init-only flags (`--domain`, `--service`, `--zone`) out of `self-host` arguments. */
function splitSelfHostInitArgs(args: ReadonlyArray<string>): {
  initArgs: Array<string>;
  restArgs: Array<string>;
} {
  const INIT_FLAGS = new Set(["--domain", "--service", "--zone"]);
  const initArgs: Array<string> = [];
  const restArgs: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (INIT_FLAGS.has(arg) && i + 1 < args.length) {
      initArgs.push(arg, args[i + 1] ?? "");
      i++;
    } else if ([...INIT_FLAGS].some((flag) => arg.startsWith(`${flag}=`))) {
      initArgs.push(arg);
    } else {
      restArgs.push(arg);
    }
  }
  return { initArgs, restArgs };
}

async function main() {
  const [first, ...given] = process.argv.slice(2);
  if (first === "--version" || first === "-v" || first === "version") {
    out(versionLine());
    return;
  }
  if (first === "init") {
    const { initMain } = await import("./lib/instance-init");
    process.exit(await initMain(given));
  }
  // `remy-id status --url https://...` and `remy-id status --help` need no instance file.
  if (
    first === "status" &&
    given.some(
      (arg) => arg === "--url" || arg.startsWith("--url=") || arg === "--help" || arg === "-h",
    )
  ) {
    await runScript("status", given);
    return;
  }
  // `remy-id admin <subcommand> --help` reads only the compiled-in oRPC contract: no instance needed.
  if (
    first === "admin" &&
    given.some((arg) => arg === "--help" || arg === "-h") &&
    given.some((arg) => !arg.startsWith("-"))
  ) {
    await runScript(
      "admin",
      given.map((arg) => (arg === "-h" ? "--help" : arg)),
    );
    return;
  }
  // The instance, before any module reads it (cli/instance-file.ts).
  let installed = installInstance(given);
  if ("error" in installed) {
    fail(installed.error);
  }
  const bare = first === undefined || first === "help" || first === "--help" || first === "-h";
  if ("missing" in installed) {
    if (bare || given.includes("--help") || given.includes("-h")) {
      out(helpWithoutInstance(installed.missing));
      return;
    }
    // `remy-id setup --domain example.com` works in one step with no separate `init`.
    if (first === "setup") {
      const { initArgs, restArgs } = splitSelfHostInitArgs(given);
      const { initMain } = await import("./lib/instance-init");
      const code = await initMain(initArgs);
      if (code !== 0) {
        process.exit(code);
      }
      installed = installInstance(restArgs);
      if ("error" in installed) {
        fail(installed.error);
      }
      if ("missing" in installed) {
        fail(installed.missing);
      }
    } else {
      if (first !== INTERNAL_COMMAND && !(COMMAND_NAMES as ReadonlyArray<string>).includes(first)) {
        process.stderr.write(`${helpWithoutInstance(installed.missing)}\n`);
        fail(`Unknown command: ${first}.`);
      }
      fail(installed.missing);
    }
  }
  const rest = installed.rest;
  if (first === INTERNAL_COMMAND) {
    await runScript(rest[0], rest.slice(1));
    return;
  }
  const c = await loadCommands();
  if (bare) {
    out(c.mainHelp());
    return;
  }
  if (!c.isCommandName(first)) {
    process.stderr.write(`${c.mainHelp()}\n`);
    fail(`Unknown command: ${first}. Run ${COMPILED ? BINARY_NAME : "bun cli/remy-id.ts"} --help.`);
  }
  if (c.asksForHelp(rest)) {
    await printHelp(c, first, rest);
    return;
  }
  if (rest.includes("--version")) {
    out(versionLine());
    return;
  }
  preflight(c, first, rest);
  const spec = c.COMMANDS[first];
  // The target runner, as package.json's scripts use it (cli/target.ts).
  const { runTarget } = await import("./target");
  const code = await runTarget([
    ...(spec.vault ? [] : ["--no-vault"]),
    ...selfCommand(),
    INTERNAL_COMMAND,
    spec.script,
    ...spec.prefix,
    ...rest,
  ]);
  process.exit(code);
}

await main();
