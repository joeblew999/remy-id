// The target runner: every Remy ID script that reaches a target goes through it (package.json, and
// the remy-id binary's commands, cli/remy-id.ts), and it is the one way to pick one (AGENTS.md
// "Staging: deploy there first"):
//
//   bun run <script> [args]                      the default environment (production)
//   bun run <script> -- [args] --target staging  staging (any environment remy-id.instance.json lists)
//   remy-id <command> [args] --target staging    the same, from the binary
//
// package.json writes each such script as `bun cli/target.ts [--no-vault | --fnox] <command…>`. The
// runner takes `--target <name>` (and `--account <id>`) out of the arguments, drops any
// REMY_ID_TARGET, FNOX_PROFILE or REMY_ID_VAULT the shell had, and hands the command the target's
// secrets from the secrets store (cli/secret-store.ts): the instance names its kind
// (remy-id.instance.json `secrets.store`), and REMY_ID_VAULT=env|fnox|sigillo in the shell picks
// another for one run.
//
//   env      the default for any instance: the shell's environment with the target's own file under
//            it (.remy-id/<target>.env beside the instance file; a shell value wins). No fnox, no
//            keychain. The runner sets REMY_ID_TARGET itself. Without CLOUDFLARE_API_TOKEN it uses
//            the token of a `wrangler login` or `cf auth login` on this computer, renewing an
//            expired one (cli/cloudflare-login.ts; REMY_ID_CLOUDFLARE_LOGIN says which), and with
//            neither it stops with a link to a token form filled in with what the walk needs. When
//            CLOUDFLARE_ACCOUNT_ID is absent it asks Cloudflare which account the token belongs to
//            (exactly one, else `--account <id>`, or a question in a terminal).
//   fnox     ours: Sigillo when this Mac's keychain holds its tokens (service sigillo-token,
//            accounts remy-id and shared; plans/secrets.md): the runner downloads the target's
//            environment of remy-id and the shared project, checks that every name fnox.toml lists
//            for the target is there (stops on a required one, warns as fnox does on the rest), and
//            runs the command itself with those values and fnox.toml's own defaults (REMY_ID_TARGET,
//            TEST_SIGN_IN). Otherwise, exactly as before: `fnox -P default exec -- …` for
//            production, `fnox -P staging exec -- …` for staging; the profile sets REMY_ID_TARGET
//            with that target's own secrets (fnox.toml).
//   sigillo  Sigillo only (its tokens must be in the keychain).
//
// Either way it sets REMY_ID_VAULT (env, sigillo or nodewarden), so the Setup CLI stores and removes
// in the store it read (cli/_lib.ts), and void.config.ts and every CLI read the target from
// REMY_ID_TARGET (server/lib/deploy-targets.ts). fnox.toml stays the list of names until the cut-over
// (embedded in the binary, cli/fnox-file.ts). When `--target` was given, REMY_ID_TARGET_NAMED says
// so: the walk starts only on a target someone named (cli/setup.ts).
//
// `--no-vault` is for commands that need no secret (`bun run smoke`): no store, and the runner sets
// REMY_ID_TARGET itself. `--fnox` reads fnox even with Sigillo's tokens (`bun run secrets:move`
// copies fnox's values into Sigillo). A command asked for `--help` runs without the store too: help
// never needs a secret. With fnox or Sigillo nothing fnox.toml manages comes from the shell.
// Rules: cli/target-args.ts; tests/deploy-targets.test.ts fails when a script skips the runner or a
// staging-only script comes back.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SECRETS_ORIGIN, SHARED_SECRETS } from "../server/lib/setup/deploy-targets";
import type { DeployTarget } from "../server/lib/setup/deploy-targets";
import { INSTANCE } from "../server/lib/setup/instance";
import { pickAccount, tokenAccounts } from "./cloudflare/cloudflare-api";
import { permissionsFor, tokenAdvice } from "./cloudflare/cloudflare-permissions";
import { envStoreEnv, envStoreFiles, readEnvFile, shownPath } from "./lib/env-store";
import { MANAGED_SECRET_NAMES, targetSecretSpecs } from "./lib/secret-manifest";
import { instanceHome, installInstance } from "./lib/instance-file";
import { macKeychain } from "./lib/keychain";
import { alignLockSender } from "./cloudflare/lock-sender";
import { COMPILED, checkoutRoot, interactive } from "./lib/runtime";
import { acquireWorkspaceLock } from "./lib/workspace-lock";
import type { WorkspaceLock } from "./lib/workspace-lock";
import { pickStore, storeOverride } from "./lib/secret-store";
import { SigilloError, sigilloClient, sigilloToken } from "./lib/sigillo";
import { PromptCancelledError, ask } from "./lib/terminal";
import {
  ACCOUNT_FLAG,
  TARGET_NAMED_ENV,
  VAULT_ENV,
  asksForHelp,
  parseRunnerArgs,
  pickTarget,
  runnerCommand,
  runnerEnv,
  sigilloValues,
  takeAccountFlag,
} from "./lib/target-args";
import type { RunnerOptions } from "./lib/target-args";

/** Nothing ran, and why. */
interface Refused {
  readonly refused: string;
}

/** Values only the runner sets for a command: never taken from a store's file or the shell. */
const RUNNER_OWNED = [
  "REMY_ID_TARGET",
  "FNOX_PROFILE",
  VAULT_ENV,
  TARGET_NAMED_ENV,
  ...(COMPILED ? ["REMY_ID_CLOUDFLARE_API", "REMY_ID_RELEASES_URL"] : []),
];

/** Why there is no Cloudflare API token, and how to create one with the walk's permissions. */
function noCredentials(
  where: string,
  target: DeployTarget,
  env: Record<string, string | undefined>,
): string {
  return [
    "CLOUDFLARE_API_TOKEN is not set. Nothing ran.",
    ...tokenAdvice(permissionsFor(), {
      account: env.CLOUDFLARE_ACCOUNT_ID?.trim() || null,
      worker: target.worker,
      zone: target.zone,
    }),
    `Then export CLOUDFLARE_API_TOKEN=… (or put CLOUDFLARE_API_TOKEN=… in ${where}) and run this again.`,
  ].join("\n");
}

/**
 * CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID for the env store: the shell's or the target's
 * file; when CLOUDFLARE_ACCOUNT_ID is absent, look it up from the token.
 */
async function resolveAccount(
  env: Record<string, string | undefined>,
  named: string | null,
  where: string,
  target: DeployTarget,
): Promise<Refused | null> {
  const token = env.CLOUDFLARE_API_TOKEN?.trim();
  if (!token) {
    return { refused: noCredentials(where, target, env) };
  }
  if (!named && env.CLOUDFLARE_ACCOUNT_ID?.trim()) {
    return null;
  }
  const listed = await tokenAccounts(token, fetch, "CLOUDFLARE_API_TOKEN");
  if ("error" in listed) {
    return {
      refused: `${listed.error}. Check the token (Cloudflare dashboard → My Profile → API Tokens), or set CLOUDFLARE_ACCOUNT_ID. Nothing ran.`,
    };
  }
  const picked = pickAccount(listed.accounts, named);
  if ("error" in picked) {
    return { refused: `${picked.error}. Nothing ran.` };
  }
  if ("account" in picked) {
    env.CLOUDFLARE_ACCOUNT_ID = picked.account.id;
    if (!named) {
      process.stderr.write(
        `note CLOUDFLARE_ACCOUNT_ID=${picked.account.id} (${picked.account.name || "the token's only account"}), looked up from the token; set it to skip the lookup\n`,
      );
    }
    return null;
  }
  const choices = picked.choose.map((a, i) => `  ${i + 1}. ${a.id}  ${a.name}`).join("\n");
  if (!interactive()) {
    return {
      refused: `CLOUDFLARE_API_TOKEN can use ${picked.choose.length} Cloudflare accounts:\n${choices}\nPick one with ${ACCOUNT_FLAG} <id> (or set CLOUDFLARE_ACCOUNT_ID). Nothing ran.`,
    };
  }
  process.stderr.write(
    `CLOUDFLARE_API_TOKEN can use ${picked.choose.length} accounts:\n${choices}\n`,
  );
  let answer: string;
  try {
    answer = await ask(`     Which one (1-${picked.choose.length}, or its id)? `);
  } catch (error) {
    if (error instanceof PromptCancelledError) {
      return { refused: "Cancelled: nothing ran." };
    }
    throw error;
  }
  const byNumber = picked.choose[Number(answer) - 1];
  const chosen = byNumber ?? picked.choose.find((a) => a.id === answer);
  if (!chosen) {
    return { refused: `${JSON.stringify(answer)} is none of them. Nothing ran.` };
  }
  env.CLOUDFLARE_ACCOUNT_ID = chosen.id;
  process.stderr.write(
    `note next time: ${ACCOUNT_FLAG} ${chosen.id} (or set CLOUDFLARE_ACCOUNT_ID)\n`,
  );
  return null;
}

/** The command's environment from the env store, or why it can't run. */
async function envStoreRun(
  target: DeployTarget,
  named: boolean,
  account: string | null,
): Promise<{ env: Record<string, string | undefined> } | Refused> {
  const files = envStoreFiles(instanceHome() ?? process.cwd(), target.name);
  const shown = shownPath(files.values);
  let fileValues: Record<string, string>;
  try {
    fileValues = readEnvFile(files.values);
  } catch (error) {
    return {
      refused: `Could not read ${shown}: ${error instanceof Error ? error.message : String(error)}. Nothing ran.`,
    };
  }
  // The runner sets REMY_ID_TARGET itself (no profile does), and keeps the shell's values: they
  // are the store.
  const base = runnerEnv(process.env, target, false, [], named);
  const { env, differs } = envStoreEnv(base, fileValues, RUNNER_OWNED);
  if (differs.length > 0) {
    process.stderr.write(
      `warn ${differs.join(", ")}: your shell's value is used, not the one in ${shown}\n`,
    );
  }
  // Never allow a stray shell TEST_SIGN_IN to leak onto a protected environment (e.g. production).
  if (target.protected && env.TEST_SIGN_IN?.trim()) {
    process.stderr.write(
      `warn ignoring TEST_SIGN_IN=${env.TEST_SIGN_IN} on protected target ${target.name}\n`,
    );
    delete env.TEST_SIGN_IN;
  }
  const problem = await resolveAccount(env, account, shown, target);
  if (problem) {
    return problem;
  }
  env[VAULT_ENV] = "env";
  return { env };
}

async function runWith(options: RunnerOptions): Promise<number | Refused> {
  const [program = "", ...given] = options.command;
  // The instance this runs as (cli/instance-file.ts): from a checkout, its own file.
  const installed = installInstance(given);
  if ("error" in installed) {
    return { refused: installed.error };
  }
  if ("missing" in installed) {
    return { refused: installed.missing };
  }
  const pick = pickTarget(installed.rest);
  if ("error" in pick) {
    return { refused: pick.error };
  }
  const { target } = pick;
  const accountFlag = takeAccountFlag(pick.rest);
  if ("error" in accountFlag) {
    return { refused: accountFlag.error };
  }
  const rest = accountFlag.rest;
  // Help never needs a secret: no store for it.
  const vaultOptions = asksForHelp(rest) ? { ...options, vault: false } : options;

  const stray = process.env.REMY_ID_TARGET?.trim();
  if (stray && stray !== target.name) {
    process.stderr.write(
      `note REMY_ID_TARGET=${stray} in this shell is ignored: this runs on ${target.name} (--target picks)\n`,
    );
  }
  const override = storeOverride(process.env[VAULT_ENV]);
  if (process.env[VAULT_ENV]?.trim() && override === null) {
    return {
      refused: `${VAULT_ENV}=${process.env[VAULT_ENV]} in this shell is not a secrets store: env, fnox or sigillo. Nothing ran.`,
    };
  }
  const kind = override === "nodewarden" ? "fnox" : (override ?? INSTANCE.secretsStore);
  const projects = { project: target.secrets.project, shared: SHARED_SECRETS.project };
  // Sigillo only when the instance names one (remy-id.instance.json secretsOrigin), and never for
  // the env store: it touches no keychain.
  const looks =
    vaultOptions.vault && !vaultOptions.fnox && kind !== "env" && SECRETS_ORIGIN !== null;
  const tokens = {
    project: looks ? sigilloToken(macKeychain, projects.project) : null,
    shared: looks ? sigilloToken(macKeychain, projects.shared) : null,
  };
  const picked = pickStore(
    vaultOptions,
    INSTANCE.secretsStore,
    override,
    { project: !!tokens.project, shared: !!tokens.shared },
    projects,
  );
  if ("error" in picked) {
    return { refused: picked.error };
  }
  const vault = picked.store;
  if (picked.store === "fnox" && picked.note) {
    process.stderr.write(`note ${picked.note}\n`);
  }
  if (accountFlag.account && vault === "fnox") {
    return {
      refused: `${ACCOUNT_FLAG} works with the env and Sigillo stores: under fnox, CLOUDFLARE_ACCOUNT_ID comes from the vault. Nothing ran.`,
    };
  }
  if (!target.isDefault) {
    const from =
      vault === "sigillo"
        ? `, Sigillo ${target.secrets.project}/${target.secrets.environment}`
        : vault === "fnox"
          ? `, fnox -P ${target.fnoxProfile}`
          : vault === "env"
            ? `, ${shownPath(envStoreFiles(instanceHome() ?? process.cwd(), target.name).values)}`
            : "";
    process.stderr.write(
      `==>  ${target.name}: Worker ${target.worker} at https://${target.host}${target.workersDev ? ` (also ${target.workersDev})` : ""}${from}\n`,
    );
  }

  // Only commands that invoke Void in a checkout need the workspace lock and void.lock.json aligned
  // (read-only commands like smoke, logs, admin, and doctor never touch tracked git files).
  const root = checkoutRoot();
  const touchesVoid =
    program === "void" ||
    program === "vp" ||
    rest.some((arg) => /(?:^|\/)(?:deploy|email-setup|setup|setup-secrets)\.ts$/.test(arg));
  let workspaceLock: WorkspaceLock | null = null;
  let savedVoidLock: { path: string; content: string } | null = null;
  if (root && touchesVoid) {
    if (process.env.REMY_ID_WORKSPACE_LOCKED !== "1") {
      const acquired = acquireWorkspaceLock(root, `${program} ${rest.join(" ")}`.trim());
      if (!acquired.ok) {
        return {
          refused: `Another Void command is already running in this checkout: ${acquired.holder}. Wait for it to finish before running ${program} (Void shares .void-wrangler.jsonc and void.lock.json per checkout).`,
        };
      }
      workspaceLock = acquired.lock;
    }
    // Snapshot void.lock.json before non-default target runs (e.g. staging) so we always restore
    // production's tracked lockfile on exit instead of leaving git dirty.
    if (!target.isDefault) {
      const lockPath = join(root, "void.lock.json");
      if (existsSync(lockPath)) {
        savedVoidLock = { path: lockPath, content: readFileSync(lockPath, "utf8") };
      }
    }
    alignLockSender(root, target);
  }

  const cleanupWorkspace = () => {
    if (savedVoidLock) {
      try {
        writeFileSync(savedVoidLock.path, savedVoidLock.content);
      } catch {
        // Best-effort restore.
      }
    }
    workspaceLock?.release();
  };

  try {
    let env: Record<string, string | undefined>;
    if (vault === "env") {
      const fromStore = await envStoreRun(target, pick.explicit, accountFlag.account);
      if ("refused" in fromStore) {
        return fromStore;
      }
      env = fromStore.env;
    } else {
      // Every name fnox.toml manages is dropped from the shell's environment first: only the target's
      // own profile (or its Sigillo environment) hands values to the command.
      env = runnerEnv(process.env, target, vault !== "none", MANAGED_SECRET_NAMES, pick.explicit);
    }
    if (workspaceLock || process.env.REMY_ID_WORKSPACE_LOCKED === "1") {
      env.REMY_ID_WORKSPACE_LOCKED = "1";
    }
    if (vault === "fnox") {
      env[VAULT_ENV] = "nodewarden";
    } else if (vault === "sigillo" && tokens.project && tokens.shared) {
      let downloaded: [Record<string, string>, Record<string, string>];
      try {
        downloaded = await Promise.all([
          sigilloClient(target.secrets, tokens.project).download(),
          sigilloClient(SHARED_SECRETS, tokens.shared).download(),
        ]);
      } catch (error) {
        return {
          refused: `${error instanceof SigilloError ? error.message : String(error)}\nNothing ran. (Without Sigillo's tokens in the keychain the runner reads fnox.)`,
        };
      }
      const values = sigilloValues(targetSecretSpecs(target), ...downloaded);
      const at = `Sigillo ${target.secrets.project}/${target.secrets.environment} or ${SHARED_SECRETS.project}/${SHARED_SECRETS.environment}`;
      if (values.missing.length > 0) {
        return {
          refused: `Missing in ${at}: ${values.missing.join(", ")}. Nothing ran. Add them in Remy Secrets (${SECRETS_ORIGIN}) or run with REMY_ID_VAULT=env.`,
        };
      }
      if (values.warned.length > 0) {
        process.stderr.write(`warn not in ${at}: ${values.warned.join(", ")}\n`);
      }
      Object.assign(env, values.env, {
        [VAULT_ENV]: "sigillo",
        REMY_ID_TARGET: target.name,
      });
      if (accountFlag.account) {
        env.CLOUDFLARE_ACCOUNT_ID = accountFlag.account;
      }
    }
    const command = runnerCommand(target, vault === "fnox", [program, ...rest]);
    if (vault === "fnox" && !Bun.which("fnox")) {
      return {
        refused: `This reads ${target.name}'s secrets through fnox, and fnox is not installed here. Install it (https://fnox.jdx.dev), store Sigillo's tokens in this Mac's keychain (plans/secrets.md), or use the env store: ${VAULT_ENV}=env for this run, or "secrets": { "store": "env" } in the instance file. Nothing ran.`,
      };
    }
    const child = Bun.spawn(command, {
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    // Ctrl+C reaches the child through the terminal; the runner just waits and passes its code on.
    process.on("SIGINT", () => {});
    return await child.exited;
  } finally {
    cleanupWorkspace();
  }
}

/**
 * Runs `args` (`[--no-vault | --fnox] <command…>`) on the target its `--target` names, and returns
 * the command's exit code; 2 when nothing ran (a bad target, a missing secret).
 */
export async function runTarget(args: ReadonlyArray<string>): Promise<number> {
  const options = parseRunnerArgs(args);
  const ran = "error" in options ? { refused: options.error } : await runWith(options);
  if (typeof ran === "number") {
    return ran;
  }
  process.stderr.write(`\n${ran.refused}\n`);
  return 2;
}

if (import.meta.main) {
  process.exit(await runTarget(process.argv.slice(2)));
}
