// Writes the instance's state file (server/lib/instance-state.ts, instance-state/<address>.json): the
// D1 and KV ids each environment's names resolve to on Cloudflare. Only this module writes it (the
// deploy records what it looked up by name, removing an environment clears its entry), always in
// the same form (renderInstanceState), so tests/deploy-targets.test.ts sees a file a person could
// have formatted.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DeployTargetName } from "../../server/lib/setup/deploy-targets";
import {
  EMPTY_INSTANCE_STATE,
  instanceStateFile,
  parseInstanceState,
  renderInstanceState,
  withEnvironmentIds,
} from "../../server/lib/setup/instance-state";
import type { CloudflareIds, InstanceState } from "../../server/lib/setup/instance-state";
import { instanceHome } from "../lib/instance-file";

/**
 * This instance's state file, relative to the instance file's folder (for messages: "recorded … in
 * <this>: commit it").
 */
export const CLOUDFLARE_IDS_FILE = instanceStateFile();

/**
 * The folder the instance file is in (cli/instance-file.ts, which loads in tests too): the checkout
 * from source, the operator's own folder for the remy-id binary. Its state lives beside it.
 */
const ROOT = instanceHome();

/** The instance's state as the file holds it (empty when there is no file yet). */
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

/** Records one environment's ids; returns true when the file changed (never without a folder). */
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
