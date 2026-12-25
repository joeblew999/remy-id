// The pure half of the target runner (cli/target.ts), so tests can load it: how `--target <name>`
// and `--account <id>` are read from a script's arguments, where the target's secrets come from
// (the secrets store: cli/secret-store.ts pickStore), the environment a command gets, and the
// command line itself. No Bun, no subprocesses.
import { pickStore } from "./secret-store";
import {
  DEFAULT_TARGET,
  DEPLOY_TARGETS,
  DEPLOY_TARGET_NAMES,
  TARGET_FLAG,
  isDeployTargetName,
} from "../src/lib/deploy-targets";
import type { DeployTarget } from "../src/lib/deploy-targets";

/** What the runner ran with: the target, and the arguments with `--target <name>` taken out. */
export interface TargetPick {
  target: DeployTarget;
  /** Whether `--target` was given (the instance's first environment is the default, never a guess). */
  explicit: boolean;
  rest: Array<string>;
}

/**
 * Reads `--target <name>` or `--target=<name>` anywhere in `args` (only that exact flag: the
 * Setup CLI's `--target-dir` stays where it is). Absent means the default environment (the
 * instance's first). A missing or unknown name, or two different names, is an error: a typo must
 * never pick a target.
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
    return { target: DEFAULT_TARGET, explicit: false, rest };
  }
  const target = isDeployTargetName(name) ? DEPLOY_TARGETS[name] : undefined;
  if (!target) {
    return {
      error: `${TARGET_FLAG} must be ${DEPLOY_TARGET_NAMES.join(" or ")}, not ${JSON.stringify(name)}`,
    };
  }
  return { target, explicit: true, rest };
}

/** The runner's own options, before the command: `--no-vault` or `--fnox`. */
export interface RunnerOptions {
  /** Run without the vault: the command needs no secret (`bun run smoke`), so no vault call. */
  vault: boolean;
  /**
   * Read the vault through fnox even when Sigillo's tokens are in the keychain: for
   * `bun run secrets:move`, which copies what fnox gives into Sigillo.
   */
  fnox: boolean;
  command: Array<string>;
}

export function parseRunnerArgs(args: ReadonlyArray<string>): RunnerOptions | { error: string } {
  let vault = true;
  let fnox = false;
  let i = 0;
  for (; i < args.length && (args[i] ?? "").startsWith("--"); i++) {
    if (args[i] === "--no-vault") {
      vault = false;
    } else if (args[i] === "--fnox") {
      fnox = true;
    } else {
      return {
        error: `Unknown runner option ${args[i]} (cli/target.ts takes --no-vault or --fnox)`,
      };
    }
  }
  if (!vault && fnox) {
    return { error: "--no-vault and --fnox contradict each other: pick one" };
  }
  const command = args.slice(i);
  if (command.length === 0) {
    return {
      error: "Usage (package.json only): bun cli/target.ts [--no-vault | --fnox] <command…>",
    };
  }
  return { vault, fnox, command };
}

/**
 * Where a command's secrets come from on a fnox instance (ours): Sigillo when the keychain holds
 * both its tokens (the `remy-id` project's and the `shared` one's) and the script didn't ask for
 * fnox; fnox otherwise, exactly as before Sigillo; none for `--no-vault`. One token without the
 * other is a half-done setup: fnox, with a note saying which token is missing. The same decision
 * pickStore makes for the `fnox` kind, which the runner calls with the instance's kind.
 */
export function pickVault(
  options: Pick<RunnerOptions, "vault" | "fnox">,
  tokens: { readonly project: boolean; readonly shared: boolean },
  projects: { readonly project: string; readonly shared: string },
): { vault: "none" | "fnox" | "sigillo"; note?: string } {
  const pick = pickStore(options, "fnox", null, tokens, projects);
  if ("error" in pick || pick.store === "env") {
    // Unreachable for the fnox kind with no override.
    return { vault: "fnox" };
  }
  if (pick.store === "fnox") {
    return pick.note ? { vault: "fnox", note: pick.note } : { vault: "fnox" };
  }
  return { vault: pick.store };
}

/** The runner's flag naming the Cloudflare account, when the token sees more than one. */
export const ACCOUNT_FLAG = "--account";

/**
 * `--account <id>` or `--account=<id>` taken out of a command's arguments (the env store looks the
 * account up from CLOUDFLARE_API_TOKEN otherwise: cli/cloudflare-api.ts tokenAccounts).
 */
export function takeAccountFlag(
  args: ReadonlyArray<string>,
): { account: string | null; rest: Array<string> } | { error: string } {
  const rest: Array<string> = [];
  const found: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      rest.push(...args.slice(i));
      break;
    }
    if (arg === ACCOUNT_FLAG) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { error: `${ACCOUNT_FLAG} needs a Cloudflare account id` };
      }
      found.push(value);
      i++;
    } else if (arg.startsWith(`${ACCOUNT_FLAG}=`)) {
      found.push(arg.slice(ACCOUNT_FLAG.length + 1));
    } else {
      rest.push(arg);
    }
  }
  const unique = [...new Set(found)];
  if (unique.length > 1) {
    return { error: `${ACCOUNT_FLAG} given twice, as ${unique.join(" and ")}: pick one` };
  }
  const account = unique[0] ?? null;
  if (account !== null && !/^[0-9a-f]{32}$/.test(account)) {
    return {
      error: `${ACCOUNT_FLAG} takes a Cloudflare account id (32 hex digits), not ${account}`,
    };
  }
  return { account, rest };
}

/** One name the target's fnox profile hands a command (fnox.toml), and where its value comes from. */
export interface FnoxSecret {
  readonly name: string;
  /** `project`: the target's own folder (Sigillo: its environment of remy-id); `shared`: Shared. */
  readonly from: "project" | "shared" | "default";
  /** The value fnox.toml writes itself (`default = "…"`): not a secret, set by the profile. */
  readonly value?: string;
  /** fnox's rule for a missing value: stop (`error`, its default), `warn`, or `ignore`. */
  readonly ifMissing: "error" | "warn" | "ignore";
}

function field(line: string, key: string): string | undefined {
  return new RegExp(`\\b${key}\\s*=\\s*"([^"]*)"`).exec(line)?.[1];
}

/**
 * Every name a fnox profile hands a command, as `fnox -P <profile> exec` resolves it: `[secrets]`,
 * then the profile's own `[profiles.<profile>.secrets]` over it (`default` is production's, with
 * none of its own).
 */
export function fnoxTargetSecrets(toml: string, profile: string): Array<FnoxSecret> {
  const found = new Map<string, FnoxSecret>();
  let section: "base" | "profile" | null = null;
  const profileOnly = new Map<string, FnoxSecret>();
  for (const raw of toml.split("\n")) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      const name = header[1] ?? "";
      section =
        name === "secrets" ? "base" : name === `profiles.${profile}.secrets` ? "profile" : null;
      continue;
    }
    const pair = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\{(.*)\}\s*$/.exec(line);
    if (!section || !pair?.[1]) {
      continue;
    }
    const body = pair[2] ?? "";
    const provider = field(body, "provider");
    const value = field(body, "default");
    const ifMissing = field(body, "if_missing");
    const secret: FnoxSecret = {
      name: pair[1],
      from: provider === "shared" ? "shared" : provider === "project" ? "project" : "default",
      ...(value === undefined ? null : { value }),
      ifMissing: ifMissing === "warn" || ifMissing === "ignore" ? ifMissing : "error",
    };
    (section === "base" ? found : profileOnly).set(secret.name, secret);
  }
  for (const [name, secret] of profileOnly) {
    found.set(name, secret);
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The values a command gets from Sigillo: each name fnox.toml lists for the target, from the
 * target's environment of `remy-id` (`project`) or from `shared`, and fnox.toml's own defaults. Only
 * listed names, as fnox. `missing` are names fnox would stop on; `warned` ones it would warn about.
 */
export function sigilloValues(
  listed: ReadonlyArray<FnoxSecret>,
  project: Readonly<Record<string, string>>,
  shared: Readonly<Record<string, string>>,
): { env: Record<string, string>; missing: Array<string>; warned: Array<string> } {
  const env: Record<string, string> = {};
  const missing: Array<string> = [];
  const warned: Array<string> = [];
  for (const secret of listed) {
    const store = secret.from === "project" ? project : secret.from === "shared" ? shared : {};
    const value = Object.hasOwn(store, secret.name) ? store[secret.name] : secret.value;
    if (value !== undefined) {
      env[secret.name] = value;
    } else if (secret.ifMissing === "error") {
      missing.push(secret.name);
    } else if (secret.ifMissing === "warn") {
      warned.push(secret.name);
    }
  }
  return { env, missing, warned };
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
 * The environment a command runs with. Nothing fnox manages comes from the shell: no REMY_ID_TARGET,
 * FNOX_PROFILE, REMY_ID_VAULT or REMY_ID_TARGET_NAMED (a stray one must not send a production
 * command to staging, or the other way round), and no secret or profile value (`managed`, from
 * fnoxManagedNames), so a command only ever sees its own target's values. With the vault, the
 * target's fnox profile (or the runner, from Sigillo: sigilloValues) sets REMY_ID_TARGET along with
 * that target's secrets; without it, the runner sets REMY_ID_TARGET itself and the command gets no
 * secret at all. `named`: `--target` named the target (TARGET_NAMED_ENV).
 */
export function runnerEnv(
  env: Readonly<Record<string, string | undefined>>,
  target: DeployTarget,
  vault: boolean,
  managed: ReadonlyArray<string> = [],
  named = false,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  for (const name of managed) {
    delete out[name];
  }
  delete out.REMY_ID_TARGET;
  delete out.FNOX_PROFILE;
  delete out[VAULT_ENV];
  delete out[TARGET_NAMED_ENV];
  delete out[CF_LOGIN_ENV];
  if (!vault) {
    out.REMY_ID_TARGET = target.name;
  }
  if (named) {
    out[TARGET_NAMED_ENV] = "1";
  }
  return out;
}

/**
 * Set by the runner when `--target` named the target (production is otherwise the default, never a
 * guess): the walk starts only on a named target, or after a person types its name (cli/setup.ts).
 */
export const TARGET_NAMED_ENV = "REMY_ID_TARGET_NAMED";

/** Whether a command was asked for its help (`--help` or `-h`): then it needs no vault. */
export function asksForHelp(args: ReadonlyArray<string>): boolean {
  const end = args.indexOf("--");
  return (end >= 0 ? args.slice(0, end) : args).some((arg) => arg === "--help" || arg === "-h");
}

/**
 * Which store the runner read (`env`, `sigillo` or `nodewarden`), for the Setup CLI to store and
 * remove in the same one (cli/_lib.ts). The runner sets it for the command. From the shell it picks
 * the store for one run over the instance's (`env`, `fnox`, `sigillo`; cli/secret-store.ts
 * storeOverride), and is then dropped like every other value the runner owns.
 */
export const VAULT_ENV = "REMY_ID_VAULT";

/**
 * Set by the env store's runner when CLOUDFLARE_API_TOKEN came from a CLI's login on this machine
 * (cli/cloudflare-login.ts): `wrangler` or `cf`, never the token. The preflight then checks an OAuth
 * token rather than an API token, and messages say where the token came from. Never from the shell.
 */
export const CF_LOGIN_ENV = "REMY_ID_CLOUDFLARE_LOGIN";

/**
 * The command line: under the target's fnox profile, always named (`-P default` for the default
 * environment), or the command itself when the runner already has the values (Sigillo) or needs
 * none.
 */
export function runnerCommand(
  target: DeployTarget,
  viaFnox: boolean,
  command: ReadonlyArray<string>,
): Array<string> {
  return viaFnox ? ["fnox", "-P", target.fnoxProfile, "exec", "--", ...command] : [...command];
}
