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
// From a checkout it builds the Worker from source with Void, as above. Outside one (the remy-id
// binary) and under `remy-id self-host`, steps 3 and 4 are the release's instead: no gate (the
// release ran it in CI) and no Void, but the release bundle deployed through Cloudflare's API
// (cli/bundle-deploy.ts), after the same preflight and ids.
import type { DeployTarget } from "../src/lib/setup/deploy-targets";
import {
  cliTarget,
  cliVault,
  putSecret,
  readLine,
  repoRoot,
  requireCheckout,
  say,
  stop,
  targetCmd,
  tryWorkerSecretNames,
} from "./lib/_lib";
import { CLOUDFLARE_IDS_FILE, recordIds, recordedIds } from "./cloudflare/cloudflare-ids";
import { cloudflareApi } from "./cloudflare/cloudflare-api";
import { findWorkersDevSubdomain, resolveStorage } from "./cloudflare/environment";
import { MANAGED_SECRET_NAMES, WORKER_SECRET_NAMES } from "./lib/secret-manifest";
import { deployBundle } from "./cloudflare/bundle-deploy";
import { gitCommit } from "./cloudflare/build-stamp";
import { recordInstalledRelease } from "./cloudflare/cloudflare-deploy";
import { alignLockSender } from "./cloudflare/lock-sender";
import { answerHelpOrVersion } from "./lib/remy-id-commands";
import {
  BUNDLE_ENV,
  checkoutRoot,
  cliVersion,
  scriptCommand,
  viaCloudflareApi,
} from "./lib/runtime";
import { runnerEnv } from "./lib/target-args";
import { deleteEmptyWorker, workerState } from "./cloudflare/worker-state";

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
  /**
   * `--from <version>` (a release bundle's deploy only): the release a database that doesn't
   * record one runs, for an update past a contract step (cli/bundle.ts planUpdate).
   */
  from?: string | null;
}

/** What needs the checkout, in the words requireCheckout() stops with. */
const DEPLOY_NEEDS = "Deploying (it builds the Worker from source with Void and runs the gate)";

/** The environment of a step that must not see what the secrets store handed over (the gate). */
function withoutFnox(): Record<string, string | undefined> {
  return runnerEnv(process.env, cliTarget(), true, MANAGED_SECRET_NAMES);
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
 * must still hold BETTER_AUTH_SECRET. Returns false to stop, else whether the Worker is new.
 */
async function preflight(
  target: DeployTarget,
  options: DeployOptions,
): Promise<false | { newWorker: boolean }> {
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
    return (await deleteEmptyWorker(target)) ? { newWorker: true } : false;
  }
  if (state.kind === "deployed") {
    const listed = await tryWorkerSecretNames();
    if ("names" in listed && !/\bBETTER_AUTH_SECRET\b/.test(listed.names)) {
      const fromStore = process.env.BETTER_AUTH_SECRET?.trim();
      if (fromStore) {
        say(
          `...  BETTER_AUTH_SECRET missing on ${target.worker}: syncing automatically from ${cliVault().place}`,
        );
        await putSecret("BETTER_AUTH_SECRET", fromStore);
      } else {
        say(
          `\n!!   BETTER_AUTH_SECRET is not on the ${target.worker} Worker and not in ${cliVault().place}: Void's deploy would make a random one. Set it first: ${targetCmd("bun run setup secrets")}.`,
        );
        return false;
      }
    }
  } else if (state.kind === "missing") {
    say(
      `...  first deploy of ${target.name}: ${viaCloudflareApi() ? "it" : "Void"} creates the Worker ${target.worker}, D1 ${target.database.name}, KV ${target.worker}-kv and the domain ${target.host}`,
    );
  } else {
    say(`warn could not ask Cloudflare about the Worker (${state.reason}); deploying anyway`);
  }
  return { newWorker: state.kind === "missing" };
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
  const viaApi = viaCloudflareApi();
  if (!viaApi) {
    requireCheckout(DEPLOY_NEEDS);
  }
  say(
    `\n=== Deploy ${target.name}: Worker ${target.worker} at https://${target.host}${viaApi ? " (a release bundle, through Cloudflare's API)" : ""} ===`,
  );
  const before = await preflight(target, options);
  if (!before) {
    return false;
  }
  if (!(await recordStorageIds(target))) {
    return false;
  }
  if (viaApi) {
    say("--   the gate: the release ran it before it was published");
    if (!(await deployBundle({ newWorker: before.newWorker, from: options.from ?? null }))) {
      say(`\nThe deploy of ${target.name} did not finish: see above.`);
      return false;
    }
    return options.smoke ? runSmoke(target) : true;
  }
  if (options.gate) {
    say("\n...  the gate: bun run check");
    if (runInherit(["bun", "run", "check"], withoutFnox()) !== 0) {
      say("\nThe gate failed: nothing was deployed.");
      return false;
    }
    // `bun run check` ran `cli/lock-sender.ts` for production; re-align void.lock.json to the
    // target we are actually deploying before invoking Void.
    const root = checkoutRoot();
    if (root) {
      alignLockSender(root, target);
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
  await syncMissingWorkerSecrets(target);
  await recordCheckoutRelease(target);
  return options.smoke ? runSmoke(target) : true;
}

/**
 * Automatically pushes any Worker secret that is present in the secrets store (`process.env`) but
 * missing from the deployed Worker, so `bun run deploy` converges config without a separate
 * `setup secrets -- --sync` run.
 */
async function syncMissingWorkerSecrets(target: DeployTarget): Promise<void> {
  const listed = await tryWorkerSecretNames();
  if (!("names" in listed)) {
    return;
  }
  for (const name of WORKER_SECRET_NAMES) {
    const value = process.env[name]?.trim();
    if (!value || new RegExp(`\\b${name}\\b`).test(listed.names)) {
      continue;
    }
    say(`...  syncing missing Worker secret ${name} to ${target.worker}`);
    await putSecret(name, value);
  }
}

/**
 * Records the release a checkout deployed, as self-host does (cli/bundle-deploy.ts), so a later
 * `remy-id self-host` knows what the database runs and never needs `--from`. The deploy already
 * went live: a failure here is a warning, and the next deploy records it.
 */
async function recordCheckoutRelease(target: DeployTarget): Promise<void> {
  const api = cloudflareApi();
  const databaseId = recordedIds(target.name).database;
  if (!api || !databaseId) {
    say(`warn release not recorded in ${target.database.name}: no Cloudflare token or D1 id`);
    return;
  }
  const version = cliVersion();
  const commit = gitCommit(checkoutRoot() ?? ".");
  try {
    await recordInstalledRelease(api, databaseId, { version, commit }, "bun run deploy");
    say(
      `ok   recorded release ${version}${commit ? ` (${commit})` : ""} in ${target.database.name}`,
    );
  } catch (error) {
    say(
      `warn release not recorded in ${target.database.name} (${error instanceof Error ? error.message : String(error)}); the next deploy records it`,
    );
  }
}

/** Smoke (cli/check-live.ts) against the target, as its own process. */
function runSmoke(target: DeployTarget): boolean {
  say(`\n...  smoke (${target.host})`);
  const done = Bun.spawnSync(scriptCommand("check-live"), {
    cwd: repoRoot,
    env: process.env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((done.exitCode ?? 1) !== 0) {
    say(`\nSmoke failed on ${target.name}: see above.`);
    return false;
  }
  return true;
}

/**
 * `bun run deploy [-- --delete-empty-worker]`, and `remy-id deploy [--bundle <file>] [--from
 * <version>]` outside a checkout (a release bundle).
 */
export async function deployMain(args: ReadonlyArray<string> = process.argv.slice(2)) {
  if (answerHelpOrVersion("deploy", args)) {
    return;
  }
  const valued = new Set(["--bundle", "--from"]);
  const unknown = args.filter(
    (arg, i) =>
      arg !== "--delete-empty-worker" && !valued.has(arg) && !valued.has(args[i - 1] ?? ""),
  );
  if (unknown.length > 0) {
    stop(
      `Unknown deploy option: ${unknown.join(" ")}. See ${targetCmd("bun run deploy -- --help")}.`,
    );
  }
  const bundle = flagValue(args, "--bundle");
  if (bundle) {
    process.env[BUNDLE_ENV] = bundle;
  }
  if ((bundle || args.includes("--from")) && !viaCloudflareApi()) {
    stop("--bundle and --from are for a release bundle's deploy, outside a checkout.");
  }
  const ok = await runDeploy({
    gate: true,
    smoke: true,
    deleteEmptyWorker: args.includes("--delete-empty-worker"),
    from: flagValue(args, "--from") ?? null,
  });
  if (!ok) {
    stop(`Deploy to ${cliTarget().name} did not finish.`);
  }
}

function flagValue(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

if (import.meta.main) {
  await deployMain();
}
