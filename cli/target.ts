// The target runner: every Remy ID script that reaches a target goes through it (package.json),
// and it is the one way to pick one (AGENTS.md "Staging: deploy there first"):
//
//   bun run <script> [args]                      the default environment (production)
//   bun run <script> -- [args] --target staging  staging (any environment remy-id.instance.json lists)
//
// package.json writes each such script as `bun cli/target.ts [--no-vault | --fnox] <command…>`. The
// runner takes `--target <name>` out of the arguments, drops any REMY_ID_TARGET, FNOX_PROFILE or
// REMY_ID_VAULT the shell had, and hands the command the target's secrets from one of two places:
//
//   Sigillo  when this Mac's keychain holds its tokens (service sigillo-token, accounts remy-id and
//            shared; plans/secrets.md): the runner downloads the target's environment of remy-id
//            and the shared project, checks that every name fnox.toml lists for the target is there
//            (stops on a required one, warns as fnox does on the rest), and runs the command itself
//            with those values and fnox.toml's own defaults (REMY_ID_TARGET, TEST_SIGN_IN).
//   fnox     otherwise, exactly as before: `fnox -P default exec -- …` for production, `fnox -P
//            staging exec -- …` for staging; the profile sets REMY_ID_TARGET with that target's own
//            secrets (fnox.toml).
//
// Either way it sets REMY_ID_VAULT (sigillo or nodewarden), so the Setup CLI stores and removes in
// the vault it read (cli/_lib.ts), and void.config.ts and every CLI read the target from
// REMY_ID_TARGET (src/lib/deploy-targets.ts). fnox.toml stays the list of names until the cut-over.
//
// `--no-vault` is for commands that need no secret (`bun run smoke`): no vault call, and the runner
// sets REMY_ID_TARGET itself. `--fnox` reads fnox even with Sigillo's tokens (`bun run secrets:move`
// copies fnox's values into Sigillo). Either way nothing fnox.toml manages comes from the shell.
// Rules: cli/target-args.ts; tests/deploy-targets.test.ts fails when a script skips the runner or a
// staging-only script comes back.
import { readFileSync } from "node:fs";
import { SECRETS_ORIGIN, SHARED_SECRETS, targetCommand } from "../src/lib/deploy-targets";
import { macKeychain } from "./keychain";
import { alignLockSender } from "./lock-sender";
import { SigilloError, sigilloClient, sigilloToken } from "./sigillo";
import {
  VAULT_ENV,
  fnoxManagedNames,
  fnoxTargetSecrets,
  parseRunnerArgs,
  pickTarget,
  pickVault,
  runnerCommand,
  runnerEnv,
  sigilloValues,
} from "./target-args";

function fail(message: string): never {
  process.stderr.write(`\n${message}\n`);
  process.exit(2);
}

const options = parseRunnerArgs(process.argv.slice(2));
if ("error" in options) {
  fail(options.error);
}
const [program = "", ...forwarded] = options.command;
const pick = pickTarget(forwarded);
if ("error" in pick) {
  fail(pick.error);
}
const { target } = pick;

const stray = process.env.REMY_ID_TARGET?.trim();
if (stray && stray !== target.name) {
  process.stderr.write(
    `note REMY_ID_TARGET=${stray} in this shell is ignored: this runs on ${target.name} (--target picks)\n`,
  );
}
const projects = { project: target.secrets.project, shared: SHARED_SECRETS.project };
// Sigillo only when the instance names one (remy-id.instance.json secretsOrigin).
const looks = options.vault && !options.fnox && SECRETS_ORIGIN !== null;
const tokens = {
  project: looks ? sigilloToken(macKeychain, projects.project) : null,
  shared: looks ? sigilloToken(macKeychain, projects.shared) : null,
};
const vault = pickVault(options, { project: !!tokens.project, shared: !!tokens.shared }, projects);
if (vault.note) {
  process.stderr.write(`note ${vault.note}\n`);
}
if (!target.isDefault) {
  const from =
    vault.vault === "sigillo"
      ? `, Sigillo ${target.secrets.project}/${target.secrets.environment}`
      : vault.vault === "fnox"
        ? `, fnox -P ${target.fnoxProfile}`
        : "";
  process.stderr.write(
    `==>  ${target.name}: Worker ${target.worker} at https://${target.host}${target.workersDev ? ` (also ${target.workersDev})` : ""}${from}\n`,
  );
}

// void.lock.json carries the sender of whichever target ran last (cli/lock-sender.ts).
alignLockSender(new URL("..", import.meta.url).pathname, target);

// Every name fnox.toml manages is dropped from the shell's environment first: only the target's
// own profile (or its Sigillo environment) hands values to the command.
const toml = readFileSync(new URL("../fnox.toml", import.meta.url), "utf8");
const env = runnerEnv(process.env, target, options.vault, fnoxManagedNames(toml));
if (vault.vault === "fnox") {
  env[VAULT_ENV] = "nodewarden";
} else if (vault.vault === "sigillo" && tokens.project && tokens.shared) {
  let downloaded: [Record<string, string>, Record<string, string>];
  try {
    downloaded = await Promise.all([
      sigilloClient(target.secrets, tokens.project).download(),
      sigilloClient(SHARED_SECRETS, tokens.shared).download(),
    ]);
  } catch (error) {
    fail(
      `${error instanceof SigilloError ? error.message : String(error)}\nNothing ran. (Without Sigillo's tokens in the keychain the runner reads fnox.)`,
    );
  }
  const values = sigilloValues(fnoxTargetSecrets(toml, target.fnoxProfile), ...downloaded);
  const at = `Sigillo ${target.secrets.project}/${target.secrets.environment} or ${SHARED_SECRETS.project}/${SHARED_SECRETS.environment}`;
  if (values.missing.length > 0) {
    fail(
      `Missing in ${at}: ${values.missing.join(", ")} (fnox.toml needs them). Nothing ran. Copy them across with: ${targetCommand("bun run secrets:move", target)}`,
    );
  }
  if (values.warned.length > 0) {
    process.stderr.write(`warn not in ${at}: ${values.warned.join(", ")}\n`);
  }
  Object.assign(env, values.env, { [VAULT_ENV]: "sigillo" });
}
const child = Bun.spawn(runnerCommand(target, vault.vault === "fnox", [program, ...pick.rest]), {
  env,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
// Ctrl+C reaches the child through the terminal; the runner just waits and passes its code on.
process.on("SIGINT", () => {});
process.exit(await child.exited);
