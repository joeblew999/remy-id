// The pure half of the target runner (cli/target.ts), so tests can load it: how `--target <name>`
// is read from a script's arguments, the environment a command gets, and the command line itself.
// No Bun, no subprocesses.
import { DEPLOY_TARGETS, DEPLOY_TARGET_NAMES, TARGET_FLAG } from "../src/lib/deploy-targets";
import type { DeployTarget, DeployTargetName } from "../src/lib/deploy-targets";

/** What the runner ran with: the target, and the arguments with `--target <name>` taken out. */
export interface TargetPick {
  target: DeployTarget;
  /** Whether `--target` was given (production is the default, never a guess). */
  explicit: boolean;
  rest: Array<string>;
}

function isTargetName(name: string): name is DeployTargetName {
  return (DEPLOY_TARGET_NAMES as ReadonlyArray<string>).includes(name);
}

/**
 * Reads `--target <name>` or `--target=<name>` anywhere in `args` (only that exact flag: the
 * Setup CLI's `--target-dir` stays where it is). Absent means production. A missing or unknown
 * name, or two different names, is an error: a typo must never pick a target.
 */
export function pickTarget(args: ReadonlyArray<string>): TargetPick | { error: string } {
  const rest: Array<string> = [];
  const names: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === TARGET_FLAG) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { error: `${TARGET_FLAG} needs a name: ${DEPLOY_TARGET_NAMES.join(" or ")}` };
      }
      names.push(value);
      i++;
    } else if (arg.startsWith(`${TARGET_FLAG}=`)) {
      names.push(arg.slice(TARGET_FLAG.length + 1));
    } else {
      rest.push(arg);
    }
  }
  const unique = [...new Set(names)];
  if (unique.length > 1) {
    return { error: `${TARGET_FLAG} given twice, as ${unique.join(" and ")}: pick one` };
  }
  const name = unique[0];
  if (name === undefined) {
    return { target: DEPLOY_TARGETS.production, explicit: false, rest };
  }
  if (!isTargetName(name)) {
    return {
      error: `${TARGET_FLAG} must be ${DEPLOY_TARGET_NAMES.join(" or ")}, not ${JSON.stringify(name)}`,
    };
  }
  return { target: DEPLOY_TARGETS[name], explicit: true, rest };
}

/** The runner's own options, before the command: `--no-vault`. */
export interface RunnerOptions {
  /** Run without fnox: the command needs no secret (`bun run smoke`), so no vault call. */
  vault: boolean;
  command: Array<string>;
}

export function parseRunnerArgs(args: ReadonlyArray<string>): RunnerOptions | { error: string } {
  let vault = true;
  let i = 0;
  for (; i < args.length && (args[i] ?? "").startsWith("--"); i++) {
    if (args[i] === "--no-vault") {
      vault = false;
    } else {
      return { error: `Unknown runner option ${args[i]} (cli/target.ts takes --no-vault)` };
    }
  }
  const command = args.slice(i);
  if (command.length === 0) {
    return { error: "Usage (package.json only): bun cli/target.ts [--no-vault] <command…>" };
  }
  return { vault, command };
}

/**
 * Every name fnox.toml declares, in `[secrets]` and in each profile's `[profiles.<name>.secrets]`
 * (one `NAME = { … }` per line): the names only a fnox profile may hand a command.
 */
export function fnoxManagedNames(toml: string): Array<string> {
  const names = new Set<string>();
  let inSecrets = false;
  for (const raw of toml.split("\n")) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      inSecrets = /^(?:profiles\.[\w-]+\.)?secrets$/.test(header[1] ?? "");
      continue;
    }
    const pair = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (inSecrets && pair?.[1]) {
      names.add(pair[1]);
    }
  }
  return [...names].sort();
}

/**
 * The names fnox.toml reads from the target's own NodeWarden folder (`provider = "project"`): what
 * an environment keeps in the vault, and what removing it must leave none of.
 */
export function fnoxProjectNames(toml: string): Array<string> {
  const names = new Set<string>();
  let inSecrets = false;
  for (const raw of toml.split("\n")) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      inSecrets = /^(?:profiles\.[\w-]+\.)?secrets$/.test(header[1] ?? "");
      continue;
    }
    const pair = /^([A-Za-z_][A-Za-z0-9_]*)\s*=.*\bprovider\s*=\s*"project"/.exec(line);
    if (inSecrets && pair?.[1]) {
      names.add(pair[1]);
    }
  }
  return [...names].sort();
}

/**
 * The environment a command runs with. Nothing fnox manages comes from the shell: no REMY_ID_TARGET
 * or FNOX_PROFILE (a stray one must not send a production command to staging, or the other way
 * round), and no secret or profile value (`managed`, from fnoxManagedNames), so a command only
 * ever sees its own target's values. With the vault, the target's fnox profile sets REMY_ID_TARGET
 * along with that target's secrets; without it, the runner sets REMY_ID_TARGET itself and the
 * command gets no secret at all.
 */
export function runnerEnv(
  env: Readonly<Record<string, string | undefined>>,
  target: DeployTarget,
  vault: boolean,
  managed: ReadonlyArray<string> = [],
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  for (const name of managed) {
    delete out[name];
  }
  delete out.REMY_ID_TARGET;
  delete out.FNOX_PROFILE;
  if (!vault) {
    out.REMY_ID_TARGET = target.name;
  }
  return out;
}

/** The command line: under the target's fnox profile, always named (`-P default` for production). */
export function runnerCommand(
  target: DeployTarget,
  vault: boolean,
  command: ReadonlyArray<string>,
): Array<string> {
  return vault ? ["fnox", "-P", target.fnoxProfile, "exec", "--", ...command] : [...command];
}
