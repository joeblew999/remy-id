// Does the target's Worker exist, and has it ever been deployed? Asked of Cloudflare's API with the
// Shared CLOUDFLARE_API_TOKEN (fnox), because two of a fresh target's traps live there:
//
// - No Worker yet: `void secret put` on a missing Worker makes an empty one (no versions), so Worker
//   secrets only ever go on after the first deploy (`bun run setup` deploys first).
// - A half-created Worker: a first deploy that failed half-way leaves a Worker with no versions,
//   and every later `void deploy` then fails with Cloudflare code 10222 until it is deleted. It
//   serves nothing, so deleting it loses nothing; `deleteEmptyWorker` refuses any Worker that has a
//   version.
import type { DeployTarget } from "../../server/lib/setup/deploy-targets";
import { cliTarget, say, stop, targetCmd, tryWorkerSecretNames } from "../lib/_lib";
import { cloudflareApi } from "./cloudflare-api";
import { findWorker } from "./environment";
import type { WorkerState } from "./environment";
import { cliCommand } from "../lib/runtime";

export type { WorkerState } from "./environment";

/** The Worker's state on Cloudflare: deployed (with versions), empty (none), missing, or unknown. */
export async function workerState(target: DeployTarget = cliTarget()): Promise<WorkerState> {
  const api = cloudflareApi();
  if (!api) {
    return {
      kind: "unknown",
      reason:
        "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing (they come from the secrets store)",
    };
  }
  return findWorker(api, target);
}

/** What to tell a person about a Worker that isn't deployed (null when it is, or can't be told). */
export function workerProblem(
  state: WorkerState,
  target: DeployTarget = cliTarget(),
): string | null {
  if (state.kind === "missing") {
    return `The ${target.name} Worker ${target.worker} doesn't exist yet: ${cliCommand(`bun run setup -- --target ${target.name}`)} deploys it first. (Worker secrets only go on after the first deploy: \`void secret put\` on a missing Worker makes an empty one, and every deploy then fails with code 10222.)`;
  }
  if (state.kind === "empty") {
    return `The ${target.name} Worker ${target.worker} exists but has never been deployed (a first deploy that failed half-way): every \`void deploy\` fails with Cloudflare code 10222 until it is deleted. ${targetCmd("bun run deploy")} offers to delete it and deploys again.`;
  }
  return null;
}

/**
 * The target Worker's secret names, for scripts that put secrets on it. Stops when there is no
 * deployed Worker yet, saying why (never `void secret put` on a missing Worker).
 */
export async function requireWorkerSecretNames(): Promise<string> {
  const listed = await tryWorkerSecretNames();
  if ("names" in listed) {
    return listed.names;
  }
  const problem = workerProblem(await workerState());
  stop(problem ?? `Could not read the Worker's secret names:\n${listed.error}`);
}

/**
 * Deletes the target's Worker only when it has no version at all (the half-created one). Returns
 * true when it is gone.
 */
export async function deleteEmptyWorker(target: DeployTarget = cliTarget()): Promise<boolean> {
  const api = cloudflareApi();
  const state = api ? await findWorker(api, target) : null;
  if (!api || !state) {
    say("warn CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing: not deleted");
    return false;
  }
  if (state.kind === "missing") {
    return true;
  }
  if (state.kind !== "empty") {
    say(
      `warn the ${target.worker} Worker ${state.kind === "deployed" ? "has versions" : `can't be checked (${state.reason})`}: not deleted`,
    );
    return false;
  }
  const res = await api.request(
    "DELETE",
    `/accounts/${encodeURIComponent(api.account)}/workers/scripts/${encodeURIComponent(target.worker)}`,
  );
  const after = await findWorker(api, target);
  if (after.kind === "missing") {
    say(`ok   deleted the empty Worker ${target.worker}: the next deploy creates it properly`);
    return true;
  }
  say(
    `warn Cloudflare did not delete the empty Worker ${target.worker} (HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}): delete it in the dashboard (Workers & Pages → ${target.worker} → Settings → Delete)`,
  );
  return false;
}

/**
 * For removes: the Worker's secret names, or why it has none (no Worker, or one never deployed:
 * its secrets went with it, or never were). Stops on any other failure.
 */
export async function workerSecretsOrGone(): Promise<{ names: string } | { gone: string }> {
  const listed = await tryWorkerSecretNames();
  if ("names" in listed) {
    return listed;
  }
  const state = await workerState();
  if (state.kind === "missing" || state.kind === "empty") {
    const target = cliTarget();
    return {
      gone: `the ${target.worker} Worker ${state.kind === "missing" ? "is not on Cloudflare" : "has no versions"}: no Worker secrets to delete`,
    };
  }
  stop(`Could not read the Worker's secret names:\n${listed.error}`);
}
