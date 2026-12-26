// Where the CLI runs from: a Remy ID checkout (`bun cli/<file>.ts`, through package.json) or the
// standalone `remy-id` binary (`bun build --compile`, cli/build-cli.ts), which carries the Bun
// runtime and every module but no checkout. This one module decides what differs between the two:
//
//   - how the CLI runs one of its own scripts again (scriptCommand): `bun cli/<script>.ts` in the
//     checkout, the binary itself with the hidden `internal` command outside it (never `bun`);
//   - how commands read in messages and help (cliCommand): `bun run setup google -- --wizard` in the
//     checkout, `remy-id setup google --wizard` from the binary;
//   - where the checkout is (checkoutRoot), for the steps that run Void from source in one (deploy,
//     `void secret …`, `void email …`, `void db execute`): the binary looks for one around the
//     working directory, or at REMY_ID_CHECKOUT; with none (or with a release bundle chosen,
//     BUNDLE_ENV), those steps go through Cloudflare's API instead (viaCloudflareApi);
//   - the version line (`--version`), and what an unattended run says when it meets a question.
//
// No Bun-only APIs at import time: tests load it.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REMY_ID_COMMIT, REMY_ID_VERSION } from "../../src/lib/setup/version";
import { gitCommit, packageVersion } from "../cloudflare/build-stamp";

declare const __REMY_ID_BINARY__: boolean | undefined;

/**
 * True in the compiled binary: cli/build-cli.ts defines __REMY_ID_BINARY__, and a binary built by
 * hand still runs from Bun's embedded file system (`/$bunfs/…`, `B:\~BUN\…` on Windows).
 */
export const COMPILED: boolean =
  (typeof __REMY_ID_BINARY__ === "boolean" && __REMY_ID_BINARY__) ||
  /\$bunfs|~BUN/.test(import.meta.url);

/** The binary's name, as a person types it. */
export const BINARY_NAME = "remy-id";

/** Names a checkout for the binary when it doesn't run inside one. */
export const CHECKOUT_ENV = "REMY_ID_CHECKOUT";

/**
 * The release bundle (cli/bundle.ts) `remy-id self-host` deploys from, checked, for every step it
 * runs: with it set, Worker steps go through Cloudflare's API even inside a checkout.
 */
export const BUNDLE_ENV = "REMY_ID_BUNDLE";

/** The hidden command the binary runs its own scripts with (the runner and the walk use it). */
export const INTERNAL_COMMAND = "internal";

/** The CLI scripts one command can run as its own process: the binary embeds each of them. */
export const CLI_SCRIPTS = [
  "admin",
  "backup",
  "check-live",
  "deploy",
  "email-setup",
  "logs",
  "mcp",
  "preflight",
  "secrets-restore",
  "self-host",
  "setup",
  "setup-app",
  "setup-apple",
  "setup-google",
  "setup-secrets",
  "setup-selftest",
  "setup-turnstile",
  "status",
] as const;
export type CliScript = (typeof CLI_SCRIPTS)[number];

export function isCliScript(name: string): name is CliScript {
  return (CLI_SCRIPTS as ReadonlyArray<string>).includes(name);
}

function packageName(dir: string): string | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return typeof parsed === "object" && parsed !== null && "name" in parsed
      ? String(parsed.name)
      : null;
  } catch {
    return null;
  }
}

/** A Remy ID checkout: its package.json is remy-id's and void.config.ts is beside it. */
export function isCheckout(dir: string): boolean {
  return existsSync(join(dir, "void.config.ts")) && packageName(dir) === "remy-id";
}

/**
 * The checkout: the one this file is in when run from source; for the binary, REMY_ID_CHECKOUT or
 * the nearest checkout at or above the working directory. Null when the binary runs outside one.
 */
export function checkoutRoot(): string | null {
  if (!COMPILED) {
    return resolve(fileURLToPath(new URL("../..", import.meta.url)));
  }
  const named = process.env[CHECKOUT_ENV]?.trim();
  if (named) {
    return isCheckout(named) ? resolve(named) : null;
  }
  for (let dir = resolve(process.cwd()); ; dir = dirname(dir)) {
    if (isCheckout(dir)) {
      return dir;
    }
    if (dirname(dir) === dir) {
      return null;
    }
  }
}

/**
 * Whether the Worker's steps (deploy, its secrets, D1 queries, email sending) go straight through
 * Cloudflare's API with a release bundle (cli/bundle-deploy.ts), rather than through Void from a
 * checkout: outside a checkout, or under `remy-id self-host`.
 */
export function viaCloudflareApi(): boolean {
  return Boolean(process.env[BUNDLE_ENV]?.trim()) || checkoutRoot() === null;
}

/** Why a step can't run without a checkout, and how to give it one. */
export function checkoutProblem(what: string): string {
  return COMPILED
    ? `${what} still runs Void from a Remy ID checkout (void.config.ts, node_modules and Bun), and there is none here. Run ${BINARY_NAME} from inside the checkout, or set ${CHECKOUT_ENV} to its folder.`
    : `${what} runs Void from this checkout, but void.config.ts is not there.`;
}

/** The command line that runs this program again (the binary, or `bun cli/remy-id.ts`). */
export function selfCommand(): Array<string> {
  return COMPILED
    ? [process.execPath]
    : [process.execPath, join(checkoutRoot() ?? ".", "cli", "remy-id.ts")];
}

/**
 * The command line that runs one CLI script as its own process, with this process's environment:
 * `bun cli/<script>.ts …` in the checkout (as package.json would, without the runner), or the
 * binary's hidden `internal <script> …` command. Never `bun` from PATH.
 */
export function scriptCommand(script: CliScript, args: ReadonlyArray<string> = []): Array<string> {
  if (COMPILED) {
    return [process.execPath, INTERNAL_COMMAND, script, ...args];
  }
  const root = checkoutRoot() ?? ".";
  for (const sub of ["", "setup", "cloudflare", "lib"]) {
    const candidate = sub
      ? join(root, "cli", sub, `${script}.ts`)
      : join(root, "cli", `${script}.ts`);
    if (existsSync(candidate)) {
      return [process.execPath, candidate, ...args];
    }
  }
  return [process.execPath, join(root, "cli", `${script}.ts`), ...args];
}

/**
 * `bun run <script>` → what the binary calls it. Scripts not listed stay as they are: they run
 * from a checkout only (`bun run check`, `bun run secrets:move`, `bun run email:status`, …).
 */
const BINARY_FORMS: Readonly<Record<string, string>> = {
  setup: "setup",
  status: "status",
  admin: "admin",
  deploy: "deploy",
  logs: "logs",
  doctor: "setup status",
  smoke: "status",
  "verify-security": "status",
  "verify:security": "status",
  "self-host": "setup",
  preflight: "setup preflight",
  backup: "setup backup",
  remove: "setup --remove-all",
  mcp: "setup mcp",
  "mcp:connect": "setup mcp",
  "setup:selftest": "setup selftest",
  "setup:secrets": "setup secrets",
  "setup:turnstile": "setup turnstile",
  "setup:google": "setup google",
  "setup:google:open": "setup google --open",
  "setup:apple": "setup apple",
  "setup:apple:open": "setup apple --open",
  "email:setup": "setup email",
  "secrets:restore": "setup restore-secrets",
};

/**
 * Every `bun run <script> [args] [-- flags]` in `text` as the binary takes it:
 * `bun run setup google -- --wizard --target staging` → `remy-id setup google --wizard --target
 * staging`. A command's arguments run until a space-free word ends (a backtick, a bracket, the end).
 */
export function binaryCommand(text: string): string {
  return text.replaceAll(
    /\bbun run ([a-z][\w:-]*)((?: (?!bun run )[^\s`()]+)*)/g,
    (whole: string, script: string, rest: string) => {
      const form = BINARY_FORMS[script];
      if (form === undefined) {
        return whole;
      }
      const words = rest.split(" ").filter((word) => word !== "");
      const separator = words.indexOf("--");
      if (separator >= 0) {
        words.splice(separator, 1);
      }
      return [`${BINARY_NAME} ${form}`, ...words].join(" ");
    },
  );
}

/** A command (or a message naming commands) as the person running this CLI types it. */
export function cliCommand(text: string): string {
  return COMPILED ? binaryCommand(text) : text;
}

/** The version this CLI is: stamped into the binary, package.json's in the checkout. */
export function cliVersion(): string {
  return COMPILED ? REMY_ID_VERSION : packageVersion(checkoutRoot() ?? ".");
}

/** `--version`: the version, the commit, and where it runs from. */
export function versionLine(): string {
  if (COMPILED) {
    return `${BINARY_NAME} ${REMY_ID_VERSION} (${REMY_ID_COMMIT ?? "commit unknown"}, ${process.platform}-${process.arch})`;
  }
  const root = checkoutRoot() ?? ".";
  const commit = gitCommit(root);
  return `${BINARY_NAME} ${packageVersion(root)} (${commit || "commit unknown"}, checkout ${root})`;
}

/** Whether a person can answer a question here: stdin is a terminal. */
export function interactive(): boolean {
  return process.stdin.isTTY === true;
}

/**
 * What an unattended run (no terminal) says instead of waiting on a question: the flag that answers
 * it up front, or that a person must answer it.
 */
export function unattendedProblem(question: string, flag?: string): string {
  const asked = question.trim().replace(/[\s:]+$/, "");
  return flag
    ? `No terminal to answer "${asked}". Answer it up front with ${cliCommand(flag)}, or run this in a terminal.`
    : `No terminal to answer "${asked}": a person must answer it. Run this in a terminal.`;
}
