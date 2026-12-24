// `bun run deploy` (the default target) and `bun run deploy -- --target staging`: the gate, then
// `void deploy`, then smoke, on the target the runner picked (cli/target.ts; it runs this under the
// target's fnox profile, so `void deploy` reads REMY_ID_TARGET in void.config.ts and gets that
// target's secrets). The Setup CLI's "first deploy" step calls the same runDeploy().
//
//   1. Before: what Cloudflare says about the target's Worker (cli/worker-state.ts). An empty one
//      (a first deploy that failed half-way) makes every deploy fail with code 10222: offered for
//      deletion, as it serves nothing. A deployed Worker without BETTER_AUTH_SECRET stops here:
//      Void's deploy would make a random one, and NodeWarden's would no longer match.
//   2. The ids: the target's D1 database and KV namespace looked up by name on Cloudflare (created
//      for a new environment; for a protected one only on its very first deploy) and recorded in
//      the instance's state (instance-state/, src/lib/instance-state.ts), which void.config.ts
//      reads (cli/environment.ts resolveStorage). A protected target's deploy stops when its names
//      resolve to other ids than the recorded ones. When the instance doesn't name its workers.dev
//      subdomain, the deploy says which one the account has.
//   3. The gate: `bun run check`, with nothing fnox handed over (no secret, no REMY_ID_TARGET), as
//      when run by hand.
//   4. `void deploy --platform cloudflare --require-email`. On failure it names the known causes:
//      code 10222 (the half-created Worker) and "identity changed" (a D1 id the build didn't keep).
//   5. Smoke (cli/check-live.ts) against the target.
//
// It builds the Worker from this checkout's source, so the remy-id binary runs it only inside a
// checkout with Bun (`remy-id deploy` says so elsewhere; stage 5 of plans/product.md deploys a
// prebuilt release instead).
import type { DeployTarget } from "../src/lib/deploy-targets";
import {
  cliTarget,
  cliVault,
  readLine,
  requireCheckout,
  say,
  stop,
  targetCmd,
  tryWorkerSecretNames,
} from "./_lib";
import { CLOUDFLARE_IDS_FILE, recordIds, recordedIds } from "./cloudflare-ids";
import { cloudflareApi } from "./cloudflare-api";
import { findWorkersDevSubdomain, resolveStorage } from "./environment";
import { FNOX_TOML } from "./fnox-file";
import { answerHelpOrVersion } from "./remy-id-commands";
import { scriptCommand } from "./runtime";
import { fnoxManagedNames, runnerEnv } from "./target-args";
import { deleteEmptyWorker, workerState } from "./worker-state";

export interface DeployOptions {
  /** Run `bun run check` first (every deploy does; the flag exists for tests of this module). */
  gate: boolean;
  /** Run smoke after (the Setup CLI runs smoke as its last step instead). */
  smoke: boolean;
  /**
   * `--delete-empty-worker`: a Worker a failed first deploy left with no versions is deleted
   * without asking (it serves nothing, and every deploy fails until it is gone).
   */
  deleteEmptyWorker?: boolean;
}

/** What needs the checkout, in the words requireCheckout() stops with. */
const DEPLOY_NEEDS = "Deploying (it builds the Worker from source with Void and runs the gate)";

/** The environment of a step that must not see what fnox handed over (the gate). */
function withoutFnox(): Record<string, string | undefined> {
  return runnerEnv(process.env, cliTarget(), true, fnoxManagedNames(FNOX_TOML));
}

function runInherit(cmd: Array<string>, env: Record<string, string | undefined>): number {
  const done = Bun.spawnSync(cmd, {
    cwd: requireCheckout(DEPLOY_NEEDS),
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return done.exitCode ?? 1;
}

/** Runs `void deploy` with the terminal attached, keeping a copy of stderr to explain a failure. */
async function voidDeploy(): Promise<{ code: number; stderr: string }> {
  const proc = Bun.spawn(
    ["bunx", "void", "deploy", "--platform", "cloudflare", "--require-email"],
    {
      cwd: requireCheckout(DEPLOY_NEEDS),
      env: process.env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "pipe",
    },
  );
  let tail = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stderr) {
    process.stderr.write(chunk);
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-64_000);
  }
  return { code: await proc.exited, stderr: tail };
}

/** Why `void deploy` failed, when it is one of the known causes. */
export function explainDeployFailure(stderr: string, target: DeployTarget): string | null {
  if (/\b10222\b/.test(stderr)) {
    return `Cloudflare code 10222: the Worker ${target.worker} was half-created by an earlier failed deploy (it has no versions). ${targetCmd("bun run deploy")} offers to delete it when it has none; or delete it in the dashboard (Workers & Pages → ${target.worker} → Settings → Delete) and deploy again.`;
  }
  if (/identity changed/i.test(stderr)) {
    return `Void refused: the build named another D1 database than the one it validated. ${CLOUDFLARE_IDS_FILE} must hold ${target.name}'s ids (this deploy records them from Cloudflare by name); check that file isn't changed by hand, then deploy again.`;
  }
  return null;
}

/**
 * Before deploying: an empty Worker is deleted (with a yes from a person), and a deployed Worker
 * must still hold BETTER_AUTH_SECRET. Returns false to stop.
 */
async function preflight(target: DeployTarget, options: DeployOptions): Promise<boolean> {
  const state = await workerState(target);
  if (state.kind === "empty") {
    say(
      `\n!!   The Worker ${target.worker} exists but has no versions (a first deploy that failed half-way): every deploy fails with code 10222 until it is deleted. It serves nothing.`,
    );
    const answer = options.deleteEmptyWorker
      ? target.worker
      : await readLine(
          `     Type the Worker's name (${target.worker}) to delete it and deploy: `,
          false,
          "--delete-empty-worker",
        );
    if (answer !== target.worker) {
      say(
        `     Not deleted. Delete it in the dashboard (Workers & Pages → ${target.worker} → Settings → Delete), then deploy again.`,
      );
      return false;
    }
    return deleteEmptyWorker(target);
  }
  if (state.kind === "deployed") {
    const listed = await tryWorkerSecretNames();
    if ("names" in listed && !/\bBETTER_AUTH_SECRET\b/.test(listed.names)) {
      say(
        `\n!!   BETTER_AUTH_SECRET is not on the ${target.worker} Worker: Void's deploy would make a random one, and ${cliVault().name}'s would no longer match. Restore it first: ${targetCmd("bun run setup secrets -- --sync")} (or ${targetCmd("bun run setup secrets")} if ${cliVault().name} has none).`,
      );
      return false;
    }
  } else if (state.kind === "missing") {
    say(
      `...  first deploy of ${target.name}: Void creates the Worker ${target.worker}, D1 ${target.database.name}, KV ${target.worker}-kv and the domain ${target.host}`,
    );
  } else {
    say(`warn could not ask Cloudflare about the Worker (${state.reason}); deploying anyway`);
  }
  return true;
}

/**
 * Looks the target's D1 and KV up by name and records their ids where void.config.ts reads them.
 * Returns false to stop (a protected target's names resolving to other ids, or Cloudflare
 * unreachable).
 */
export async function recordStorageIds(target: DeployTarget): Promise<boolean> {
  const api = cloudflareApi();
  if (!api) {
    say(
      "\n!!   CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing: can't look up the D1 and KV ids.",
    );
    return false;
  }
  const resolved = await resolveStorage(api, target, recordedIds(target.name));
  if (!resolved.ok) {
    say(`\n!!   ${resolved.problem}`);
    return false;
  }
  for (const note of resolved.notes) {
    say(`ok   ${note}`);
  }
  if (recordIds(target.name, resolved.ids)) {
    say(`ok   recorded ${target.name}'s ids in ${CLOUDFLARE_IDS_FILE}: commit it`);
  }
  // The instance's workers.dev subdomain against the account's (a copied instance file names
  // another account's).
  const subdomain = await findWorkersDevSubdomain(api);
  const named = target.workersDev?.split(".")[1] ?? null;
  if (subdomain && named !== subdomain) {
    say(
      named
        ? `warn remy-id.instance.json names the workers.dev subdomain ${named}, but this account's is ${subdomain}: set "workersDevSubdomain": "${subdomain}"`
        : `note the account's workers.dev subdomain is ${subdomain}: add "workersDevSubdomain": "${subdomain}" to remy-id.instance.json to register https://${target.worker}.${subdomain}.workers.dev with Google, Apple and Turnstile too`,
    );
  }
  return true;
}

/** The pipeline; returns true when every step passed. */
export async function runDeploy(options: DeployOptions): Promise<boolean> {
  const target = cliTarget();
  requireCheckout(DEPLOY_NEEDS);
  say(`\n=== Deploy ${target.name}: Worker ${target.worker} at https://${target.host} ===`);
  if (!(await preflight(target, options))) {
    return false;
  }
  if (!(await recordStorageIds(target))) {
    return false;
  }
  if (options.gate) {
    say("\n...  the gate: bun run check");
    if (runInherit(["bun", "run", "check"], withoutFnox()) !== 0) {
      say("\nThe gate failed: nothing was deployed.");
      return false;
    }
  }
  say(`\n...  void deploy --platform cloudflare --require-email (${target.name})`);
  const deployed = await voidDeploy();
  if (deployed.code !== 0) {
    const why = explainDeployFailure(deployed.stderr, target);
    if (why) {
      say(`\n!!   ${why}`);
    }
    return false;
  }
  if (options.smoke) {
    say(`\n...  smoke (${target.host})`);
    if (runInherit(scriptCommand("check-live"), process.env) !== 0) {
      say(`\nSmoke failed on ${target.name}: see above.`);
      return false;
    }
  }
  return true;
}

/** `bun run deploy [-- --delete-empty-worker]` (and `remy-id deploy` inside a checkout). */
export async function deployMain(args: ReadonlyArray<string> = process.argv.slice(2)) {
  if (answerHelpOrVersion("deploy", args)) {
    return;
  }
  const unknown = args.filter((arg) => arg !== "--delete-empty-worker");
  if (unknown.length > 0) {
    stop(
      `Unknown deploy option: ${unknown.join(" ")}. See ${targetCmd("bun run deploy -- --help")}.`,
    );
  }
  const ok = await runDeploy({
    gate: true,
    smoke: true,
    deleteEmptyWorker: args.includes("--delete-empty-worker"),
  });
  if (!ok) {
    stop(`Deploy to ${cliTarget().name} did not finish.`);
  }
}

if (import.meta.main) {
  await deployMain();
}
