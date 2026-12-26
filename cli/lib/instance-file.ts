// Which remy-id.instance.json the CLI runs as (plans/product.md stage 4, "the binary reads the
// operator's instance file"). The remy-id binary is built from our checkout, so the file compiled
// into it is ours: it must never be another operator's instance. So the binary finds the operator's
// file at run time, in this order:
//
//   --instance <path>        named on the command line (taken out before the command sees it)
//   REMY_ID_INSTANCE=<path>  named in the environment (the CLI sets it for its own children)
//   the current folder, then each folder above it
//   the checkout's own file  when the binary runs inside (or is pointed at) a Remy ID checkout
//
// and checks it with the same schema the Worker's is checked with (server/lib/instance-schema.ts).
// Outside a checkout, with none found, it says exactly how to make one (`remy-id init`).
//
// From a checkout (`bun run …`, `bun cli/remy-id.ts …`) the CLI is that checkout's instance, the
// file void.config.ts reads too; naming another one there is refused, so a command and the Void
// steps it runs never disagree about the instance.
//
// The instance's state (instance-state/<address>.json) and the env store's files (.remy-id/) live
// beside the file it found (instanceHome). No Bun-only APIs: tests load it.
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  INSTANCE_FILE,
  instanceOverride,
  parseInstance,
  setInstanceOverride,
} from "../../server/lib/setup/instance-schema";
import type { Instance } from "../../server/lib/setup/instance-schema";
import { BINARY_NAME, COMPILED, checkoutRoot } from "./runtime";

/** The flag that names an instance file. */
export const INSTANCE_FLAG = "--instance";
/** The environment variable that names one (and carries the found one to the CLI's children). */
export const INSTANCE_ENV = "REMY_ID_INSTANCE";

/** `--instance <path>` or `--instance=<path>` taken out of the arguments. */
export function takeInstanceFlag(
  args: ReadonlyArray<string>,
): { path: string | null; rest: Array<string> } | { error: string } {
  const rest: Array<string> = [];
  const paths: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      rest.push(...args.slice(i));
      break;
    }
    if (arg === INSTANCE_FLAG) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { error: `${INSTANCE_FLAG} needs the path of a ${INSTANCE_FILE}` };
      }
      paths.push(value);
      i++;
    } else if (arg.startsWith(`${INSTANCE_FLAG}=`)) {
      paths.push(arg.slice(INSTANCE_FLAG.length + 1));
    } else {
      rest.push(arg);
    }
  }
  if (new Set(paths).size > 1) {
    return { error: `${INSTANCE_FLAG} given twice, as ${paths.join(" and ")}: pick one` };
  }
  return { path: paths[0] ?? null, rest };
}

export interface InstanceSearch {
  /** `--instance`'s value, if given. */
  readonly flag: string | null;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** The standalone binary (true) or a run from a checkout's source (false). */
  readonly compiled: boolean;
  /** The Remy ID checkout this runs in or from (cli/runtime.ts checkoutRoot), if any. */
  readonly checkout: string | null;
}

export type InstanceFound =
  | {
      readonly kind: "file";
      readonly path: string;
      readonly from: "flag" | "env" | "search" | "checkout";
    }
  /** From a checkout's source: the checkout's own file, compiled in. */
  | { readonly kind: "checkout" }
  | { readonly kind: "missing"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

/** What to say when no instance file is found: exactly how to make one. */
export function missingInstanceMessage(cwd: string): string {
  return [
    `No ${INSTANCE_FILE} in this folder or any folder above it (${cwd}).`,
    "Remy ID needs one: it names your domain, your service and its environments, and every",
    "Cloudflare name follows from them.",
    "",
    "Make one here (it asks for what you leave out, in a terminal):",
    `  ${BINARY_NAME} init --domain example.com`,
    "",
    `Or name one: ${BINARY_NAME} <command> ${INSTANCE_FLAG} <path> (or ${INSTANCE_ENV}=<path>).`,
  ].join("\n");
}

function absolute(path: string, cwd: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path);
}

/** Finds the instance file the CLI runs as (the order at the top of this file). */
export function findInstanceFile(
  search: InstanceSearch,
  exists: (path: string) => boolean = existsSync,
): InstanceFound {
  const named = search.flag ?? search.env[INSTANCE_ENV]?.trim() ?? null;
  const from = search.flag ? "flag" : "env";
  if (!search.compiled) {
    // From source: the checkout's file. Naming the same file is fine; another one is refused.
    const own = search.checkout ? join(search.checkout, INSTANCE_FILE) : null;
    if (named && (own === null || absolute(named, search.cwd) !== own)) {
      return {
        kind: "error",
        message: `From a checkout the CLI runs as that checkout's instance (${own ?? INSTANCE_FILE}), the file void.config.ts reads too: edit that file, or run the ${BINARY_NAME} binary with ${INSTANCE_FLAG} <path>. Nothing ran.`,
      };
    }
    return { kind: "checkout" };
  }
  if (named) {
    const path = absolute(named, search.cwd);
    if (!exists(path)) {
      return {
        kind: "error",
        message: `No instance file at ${path} (named by ${from === "flag" ? INSTANCE_FLAG : INSTANCE_ENV}). Make one with: ${BINARY_NAME} init --domain example.com`,
      };
    }
    return { kind: "file", path, from };
  }
  for (let dir = resolve(search.cwd); ; dir = dirname(dir)) {
    const path = join(dir, INSTANCE_FILE);
    if (exists(path)) {
      return { kind: "file", path, from: "search" };
    }
    if (dirname(dir) === dir) {
      break;
    }
  }
  if (search.checkout) {
    const path = join(search.checkout, INSTANCE_FILE);
    if (exists(path)) {
      return { kind: "file", path, from: "checkout" };
    }
  }
  return { kind: "missing", message: missingInstanceMessage(search.cwd) };
}

/** Reads and checks an instance file; a mistake comes back as the fields it is in. */
export function loadInstanceFile(
  path: string,
  read: (path: string) => string = (file) => readFileSync(file, "utf8"),
): { instance: Instance } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(read(path));
  } catch (error) {
    return {
      error: `${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    return { instance: parseInstance(raw, path) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Picks this run's instance before anything reads it: takes `--instance` out of `args`, finds the
 * file, checks it, makes it the instance (setInstanceOverride) and hands its path to the CLI's
 * children (REMY_ID_INSTANCE). Returns the arguments without `--instance`, "missing" when the
 * binary found none (the caller says how to make one, or runs a command that needs none), or why
 * it can't run.
 */
export function installInstance(
  args: ReadonlyArray<string>,
): { rest: Array<string> } | { missing: string } | { error: string } {
  const taken = takeInstanceFlag(args);
  if ("error" in taken) {
    return taken;
  }
  const set = instanceOverride();
  if (set && taken.path === null) {
    return { rest: taken.rest };
  }
  const found = findInstanceFile({
    flag: taken.path,
    env: process.env,
    cwd: process.cwd(),
    compiled: COMPILED,
    checkout: checkoutRoot(),
  });
  if (found.kind === "error") {
    return { error: found.message };
  }
  if (found.kind === "missing") {
    return { missing: found.message };
  }
  if (found.kind === "file") {
    if (set && set.path !== found.path) {
      return {
        error: `This run already uses the instance file ${set.path}, not ${found.path}. Nothing ran.`,
      };
    }
    const loaded = loadInstanceFile(found.path);
    if ("error" in loaded) {
      return { error: loaded.error };
    }
    setInstanceOverride({ instance: loaded.instance, path: found.path });
    process.env[INSTANCE_ENV] = found.path;
  }
  return { rest: taken.rest };
}

/**
 * The folder the instance file is in: the instance's state and the env store's files live here.
 * The checkout from source; null for the binary before it has found an instance.
 */
export function instanceHome(): string | null {
  const set = instanceOverride();
  return set ? dirname(set.path) : checkoutRoot();
}

/** The instance file this run uses, for messages. */
export function instanceFilePath(): string {
  const set = instanceOverride();
  if (set) {
    return set.path;
  }
  const root = checkoutRoot();
  return root ? join(root, INSTANCE_FILE) : INSTANCE_FILE;
}
