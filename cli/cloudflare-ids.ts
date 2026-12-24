// Writes the instance's state file (src/lib/instance-state.ts, instance-state/<address>.json): the
// D1 and KV ids each environment's names resolve to on Cloudflare. Only this module writes it (the
// deploy records what it looked up by name, removing an environment clears its entry), always in
// the same form (renderInstanceState), so tests/deploy-targets.test.ts sees a file a person could
// have formatted.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DeployTargetName } from "../src/lib/deploy-targets";
import {
  EMPTY_INSTANCE_STATE,
  instanceStateFile,
  parseInstanceState,
  renderInstanceState,
  withEnvironmentIds,
} from "../src/lib/instance-state";
import type { CloudflareIds, InstanceState } from "../src/lib/instance-state";
import { checkoutRoot } from "./runtime";

/** This instance's state file, repo-relative (for messages: "recorded … in <this>: commit it"). */
export const CLOUDFLARE_IDS_FILE = instanceStateFile();

/**
 * The checkout (cli/runtime.ts, which loads in tests too, unlike cli/_lib.ts's Bun-only repoRoot).
 * Null for the remy-id binary outside one: it has no state file, and keeps ids for this run only.
 */
const ROOT = checkoutRoot();

/** The instance's state as the file holds it (empty when there is no file, or no checkout). */
export function readInstanceState(root = ROOT): InstanceState {
  const path = root === null ? null : join(root, CLOUDFLARE_IDS_FILE);
  return path !== null && existsSync(path)
    ? parseInstanceState(readFileSync(path, "utf8"), CLOUDFLARE_IDS_FILE)
    : EMPTY_INSTANCE_STATE;
}

/** In-process view of the file: what this run last wrote (read once at start). */
let current: InstanceState = readInstanceState();

export function recordedIds(name: DeployTargetName): CloudflareIds {
  return current.cloudflareIds[name] ?? {};
}

/** Records one environment's ids; returns true when the file changed (never without a checkout). */
export function recordIds(name: DeployTargetName, ids: CloudflareIds, root = ROOT): boolean {
  const next = withEnvironmentIds(current, name, ids);
  const before = renderInstanceState(current);
  const after = renderInstanceState(next);
  current = next;
  if (before === after || root === null) {
    return false;
  }
  const path = join(root, CLOUDFLARE_IDS_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, after);
  return true;
}
