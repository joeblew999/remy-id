// The secrets store (AGENTS.md "Names we use"; plans/product.md stage 3): where the Setup CLI keeps
// the values a target needs that can't be read back from Cloudflare (the Worker's secrets are
// write-only) and carries them from one step to the next. One interface, three kinds:
//
//   env      the default: the process environment, plus a 0600 file per target beside the
//            instance file (cli/env-store.ts). Nothing to install.
//   fnox     NodeWarden through fnox profiles (fnox.toml) and the vault's own `mise run vault:*`
//            tasks: ours, exactly as before.
//   sigillo  Sigillo through its REST API, with this Mac's keychain holding its tokens and the
//            values a remove takes away (cli/sigillo.ts): ours, exactly as before.
//
// The instance names its kind (remy-id.instance.json `secrets.store`; REMY_ID_VAULT overrides it for
// one run), and the target runner (cli/target.ts) reads the target's values from it. With `fnox`
// the runner still reads Sigillo when the keychain holds its tokens (pickStore), as it did before
// stores had kinds. The runner tells the command which one it read (REMY_ID_VAULT: `env`,
// `nodewarden` or `sigillo`), so vaultSet and vaultRemove (cli/_lib.ts, the single doorway) write
// to that same one.
//
// The stores take their effects as arguments (spawn, keychain, Sigillo client, files), so tests run
// each against fakes. No Bun-only APIs at import time.
import type { DeployTarget } from "../../server/lib/setup/deploy-targets";
import type { SecretsStoreKind } from "../../server/lib/setup/instance-schema";
import { envFileRemove, envFileSet } from "./env-store";
import type { EnvStoreFiles } from "./env-store";
import type { Keychain } from "./keychain";
import { removeSecret } from "./sigillo";
import type { SigilloClient } from "./sigillo";

export type { SecretsStoreKind } from "../../server/lib/setup/instance-schema";

/** What a remove did: kept somewhere it can be put back from, wasn't there, or can't be done here. */
export type RemoveResult = "removed" | "absent" | "unavailable";

export interface SecretStore {
  /** The kind the runner read (`fnox` reads NodeWarden, or Sigillo: then it is `sigillo`). */
  readonly kind: SecretsStoreKind;
  /** Stores one value in the target's place (`folder`: its NodeWarden folder, for fnox). */
  set(name: string, value: string, folder: string): Promise<void>;
  /** Removes one value, keeping it so it can be put back. */
  remove(name: string, folder: string): Promise<RemoveResult>;
}

/** What the runner reads for one run: a store, or none (`--no-vault`, help). */
export type StorePick =
  | { readonly store: "none" }
  | { readonly store: "env" }
  | { readonly store: "fnox"; readonly note?: string }
  | { readonly store: "sigillo" }
  | { readonly error: string };

/** The value REMY_ID_VAULT may take from the shell to override the instance's store for one run. */
export function storeOverride(value: string | undefined): SecretsStoreKind | "nodewarden" | null {
  const given = value?.trim().toLowerCase();
  if (!given) {
    return null;
  }
  if (given === "env" || given === "fnox" || given === "sigillo" || given === "nodewarden") {
    return given;
  }
  return null;
}

/**
 * Which store the runner reads. `instance`: the instance's kind; `override`: REMY_ID_VAULT from the
 * shell (`nodewarden`, what the runner hands a command that read fnox, means fnox without Sigillo);
 * `tokens`: whether this Mac's keychain holds Sigillo's two tokens (looked up only when the instance
 * names a Sigillo). With `fnox`, both tokens pick Sigillo and one alone is a half-done setup that
 * reads fnox with a note, exactly as before kinds; `--fnox` (the move) always reads fnox.
 */
export function pickStore(
  options: { readonly vault: boolean; readonly fnox: boolean },
  instance: SecretsStoreKind,
  override: SecretsStoreKind | "nodewarden" | null,
  tokens: { readonly project: boolean; readonly shared: boolean },
  projects: { readonly project: string; readonly shared: string },
): StorePick {
  if (!options.vault) {
    return { store: "none" };
  }
  if (options.fnox || override === "nodewarden") {
    return { store: "fnox" };
  }
  const kind = override ?? instance;
  if (kind === "env") {
    return { store: "env" };
  }
  if (kind === "sigillo") {
    if (tokens.project && tokens.shared) {
      return { store: "sigillo" };
    }
    const missing = [
      tokens.project ? null : projects.project,
      tokens.shared ? null : projects.shared,
    ].filter(Boolean);
    return {
      error: `The secrets store is Sigillo, and this Mac's keychain has no Sigillo token for ${missing.join(" or ")}. Store it (plans/secrets.md), or pick another store with REMY_ID_VAULT=env or fnox. Nothing ran.`,
    };
  }
  if (tokens.project && tokens.shared) {
    return { store: "sigillo" };
  }
  if (tokens.project || tokens.shared) {
    const missing = tokens.project ? projects.shared : projects.project;
    return {
      store: "fnox",
      note: `the keychain has Sigillo's ${tokens.project ? projects.project : projects.shared} token but not its ${missing} one, so this reads fnox; add it to read Sigillo`,
    };
  }
  return { store: "fnox" };
}

/** A subprocess the fnox store starts (Bun.spawn in cli/_lib.ts; a fake in tests). */
export interface Spawned {
  readonly pid: number;
  readonly exited: Promise<number>;
  /** Its stderr, when piped. */
  readonly stderr?: Promise<string>;
}

export interface FnoxStoreDeps {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where the vault task's stdout goes now: inherit, or stderr when stdout carries JSON. */
  stdout(): "inherit" | 2;
  spawn(
    cmd: Array<string>,
    options: {
      cwd: string;
      env: Record<string, string | undefined>;
      stdin: "inherit" | "ignore";
      stdout: "inherit" | 2;
      stderr: "inherit" | "pipe";
    },
  ): Spawned;
  killTree(pid: number): void;
  diagnosis(): Promise<string>;
  say(message: string): void;
  stop(message: string): never;
  /** Keeps process.env in step with the vault for later steps of this run. */
  readonly ownFolder: string;
  readonly processEnv: Record<string, string | undefined>;
  readonly timeoutMs?: number;
}

/**
 * NodeWarden through the vault's own tasks: `mise run vault:set NAME --folder F` with the value in
 * VAULT_VALUE, `mise run vault:remove NAME --folder F` (exit 3: absent) moving it to the Trash. The
 * same commands, environment and timeouts as before stores had kinds.
 */
export function fnoxStore(deps: FnoxStoreDeps): SecretStore {
  const timeout = deps.timeoutMs ?? 60_000;
  return {
    kind: "fnox",
    async set(name, value, folder) {
      deps.say(`...  storing ${name} in NodeWarden (${folder})`);
      const proc = deps.spawn(["mise", "run", "vault:set", name, "--folder", folder], {
        cwd: deps.cwd,
        env: { ...deps.env, VAULT_VALUE: value, FNOX_NON_INTERACTIVE: "1" },
        stdin: "inherit",
        stdout: deps.stdout(),
        stderr: "inherit",
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        deps.killTree(proc.pid);
      }, timeout);
      const code = await proc.exited;
      clearTimeout(timer);
      if (timedOut) {
        deps.stop(`mise run vault:set ${name} timed out after 60s. ${await deps.diagnosis()}`);
      }
      if (code !== 0) {
        deps.stop(`mise run vault:set ${name} failed (exit ${code}).`);
      }
      // fnox filled process.env when this process started: keep it in step with NodeWarden, so
      // later steps in the same run (e.g. `bun run setup mcp` deciding whether to rotate) see it.
      if (folder === deps.ownFolder) {
        deps.processEnv[name] = value;
      }
    },
    async remove(name, folder) {
      deps.say(`...  removing ${name} from NodeWarden (${folder})`);
      const proc = deps.spawn(["mise", "run", "vault:remove", name, "--folder", folder], {
        cwd: deps.cwd,
        env: { ...deps.env, FNOX_NON_INTERACTIVE: "1" },
        stdin: "ignore",
        stdout: deps.stdout(),
        stderr: "pipe",
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        deps.killTree(proc.pid);
      }, timeout);
      const err = proc.stderr ?? Promise.resolve("");
      const code = await proc.exited;
      clearTimeout(timer);
      if (timedOut) {
        deps.stop(`mise run vault:remove ${name} timed out after 60s. ${await deps.diagnosis()}`);
      }
      if ((code === 0 || code === 3) && folder === deps.ownFolder) {
        // Same reason as set: later steps in this run must not see the old value.
        delete deps.processEnv[name];
      }
      if (code === 3) {
        return "absent";
      }
      const errText = (await err).trim();
      if (code !== 0 && /no task|not found.*vault:remove|vault:remove.*not found/i.test(errText)) {
        return "unavailable";
      }
      if (code !== 0) {
        deps.stop(`mise run vault:remove ${name} failed (exit ${code}):\n${errText}`);
      }
      return "removed";
    },
  };
}

export interface SigilloStoreDeps {
  readonly target: DeployTarget;
  /** The client for the target's environment (made once, with the keychain's token). */
  client(): SigilloClient;
  readonly keychain: Keychain;
  /** "Sigillo (remy-id/staging)". */
  readonly place: string;
  say(message: string): void;
  stop(message: string): never;
  readonly processEnv: Record<string, string | undefined>;
}

/** Runs a Sigillo call, stopping with its words when it (or the keychain) fails. */
async function viaSigillo<T>(
  deps: SigilloStoreDeps,
  what: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof Error) {
      deps.stop(`Could not ${what}: ${error.message}`);
    }
    throw error;
  }
}

/**
 * Sigillo: the target's environment of the instance's project. A remove keeps the value in this
 * Mac's keychain first (Sigillo keeps no old value a token can read). Exactly as before.
 */
export function sigilloStore(deps: SigilloStoreDeps): SecretStore {
  const ownFolderOnly = (folder: string) => {
    if (folder !== deps.target.vaultFolder) {
      deps.stop(
        `Sigillo holds only ${deps.target.name}'s own secrets for this command, not NodeWarden's ${folder}.`,
      );
    }
  };
  return {
    kind: "sigillo",
    async set(name, value, folder) {
      ownFolderOnly(folder);
      const client = deps.client();
      deps.say(`...  storing ${name} in ${deps.place}`);
      await viaSigillo(deps, `store ${name}`, () => client.set({ [name]: value }));
      // Later steps in this run see the new value.
      deps.processEnv[name] = value;
    },
    async remove(name, folder) {
      ownFolderOnly(folder);
      const client = deps.client();
      deps.say(`...  removing ${name} from ${deps.place}`);
      const result = await viaSigillo(deps, `remove ${name}`, () =>
        removeSecret(client, deps.keychain, name),
      );
      delete deps.processEnv[name];
      return result;
    },
  };
}

export interface EnvStoreDeps {
  readonly target: DeployTarget;
  readonly files: EnvStoreFiles;
  /** ".remy-id/staging.env", as a person reads it here. */
  readonly shown: string;
  say(message: string): void;
  stop(message: string): never;
  readonly processEnv: Record<string, string | undefined>;
}

/**
 * The env store: values in the target's 0600 file (and this process's environment, so later steps
 * see them); a remove keeps the value in the removed-values file. A value set only in the shell is
 * the shell's: a remove says to unset it there.
 */
export function envStore(deps: EnvStoreDeps): SecretStore {
  const ownFolderOnly = (folder: string) => {
    if (folder !== deps.target.vaultFolder) {
      deps.stop(
        `The env store holds only ${deps.target.name}'s own secrets (${deps.shown}), not ${folder}.`,
      );
    }
  };
  return {
    kind: "env",
    set(name, value, folder) {
      ownFolderOnly(folder);
      deps.say(`...  storing ${name} in ${deps.shown}`);
      try {
        envFileSet(deps.files, name, value);
      } catch (error) {
        deps.stop(
          `Could not write ${deps.shown}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      deps.processEnv[name] = value;
      return Promise.resolve();
    },
    remove(name, folder) {
      ownFolderOnly(folder);
      deps.say(`...  removing ${name} from ${deps.shown}`);
      let result: "removed" | "absent";
      try {
        result = envFileRemove(deps.files, name);
      } catch (error) {
        deps.stop(
          `Could not change ${deps.shown}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (result === "absent" && deps.processEnv[name]?.trim()) {
        deps.say(
          `warn ${name} is set in your shell's environment, not in ${deps.shown}: unset it there too`,
        );
      }
      delete deps.processEnv[name];
      return Promise.resolve(result);
    },
  };
}
