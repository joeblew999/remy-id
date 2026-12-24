// The target runner: every Remy ID script that reaches a target goes through it (package.json),
// and it is the one way to pick one (AGENTS.md "Staging: deploy there first"):
//
//   bun run <script> [args]                      production (the default)
//   bun run <script> -- [args] --target staging  staging
//
// package.json writes each such script as `bun cli/target.ts [--no-vault] <command…>`. The runner
// takes `--target <name>` out of the arguments, drops any REMY_ID_TARGET or FNOX_PROFILE the shell
// had, and runs the command under the target's fnox profile, named every time
// (`fnox -P default exec -- …` for production, `fnox -P staging exec -- …` for staging): the
// profile sets REMY_ID_TARGET with that target's own secrets (fnox.toml), and void.config.ts and
// every CLI read the target from REMY_ID_TARGET (src/lib/deploy-targets.ts).
//
// `--no-vault` is for commands that need no secret (`bun run smoke`): no fnox, no vault call, and
// the runner sets REMY_ID_TARGET itself. Either way nothing fnox.toml manages comes from the
// shell. Rules: cli/target-args.ts; tests/deploy-targets.test.ts
// fails when a script skips the runner or a staging-only script comes back.
import { readFileSync } from "node:fs";
import { workersDevHost } from "../src/lib/deploy-targets";
import { alignLockSender } from "./lock-sender";
import {
  fnoxManagedNames,
  parseRunnerArgs,
  pickTarget,
  runnerCommand,
  runnerEnv,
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
if (target.name !== "production") {
  process.stderr.write(
    `==>  ${target.name}: Worker ${target.worker} at https://${target.host} (also ${workersDevHost(target)})${options.vault ? `, fnox -P ${target.fnoxProfile}` : ""}\n`,
  );
}

// void.lock.json carries the sender of whichever target ran last (cli/lock-sender.ts).
alignLockSender(new URL("..", import.meta.url).pathname, target);

// Every name fnox.toml manages is dropped from the shell's environment first: only the target's
// own profile hands values to the command.
const managed = fnoxManagedNames(readFileSync(new URL("../fnox.toml", import.meta.url), "utf8"));
const child = Bun.spawn(runnerCommand(target, options.vault, [program, ...pick.rest]), {
  env: runnerEnv(process.env, target, options.vault, managed),
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
// Ctrl+C reaches the child through the terminal; the runner just waits and passes its code on.
process.on("SIGINT", () => {});
process.exit(await child.exited);
