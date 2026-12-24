// Writes the instance's state file (src/lib/instance-state.ts, instance-state/<address>.json): the
// D1 and KV ids each environment's names resolve to on Cloudflare. Only this module writes it (the
// deploy records what it looked up by name, removing an environment clears its entry), always in
// the same form (renderInstanceState), so tests/deploy-targets.test.ts sees a file a person could
// have formatted.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeployTargetName } from "../src/lib/deploy-targets";
import {
  EMPTY_INSTANCE_STATE,
  instanceStateFile,
  parseInstanceState,
  renderInstanceState,
  withEnvironmentIds,
} from "../src/lib/instance-state";
import type { CloudflareIds, InstanceState } from "../src/lib/instance-state";

/** This instance's state file, repo-relative (for messages: "recorded … in <this>: commit it"). */
export const CLOUDFLARE_IDS_FILE = instanceStateFile();

/** The checkout (this module loads in tests too, so not cli/_lib.ts's Bun-only repoRoot). */
const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The instance's state as the file holds it (empty when there is no file yet). */
export function readInstanceState(root = ROOT): InstanceState {
  const path = join(root, CLOUDFLARE_IDS_FILE);
  return existsSync(path)
    ? parseInstanceState(readFileSync(path, "utf8"), CLOUDFLARE_IDS_FILE)
    : EMPTY_INSTANCE_STATE;
}

/** In-process view of the file: what this run last wrote (read once at start). */
let current: InstanceState = readInstanceState();

export function recordedIds(name: DeployTargetName): CloudflareIds {
  return current.cloudflareIds[name] ?? {};
}

/** Records one environment's ids; returns true when the file changed. */
export function recordIds(name: DeployTargetName, ids: CloudflareIds, root = ROOT): boolean {
  const next = withEnvironmentIds(current, name, ids);
  const before = renderInstanceState(current);
  const after = renderInstanceState(next);
  current = next;
  if (before === after) {
    return false;
  }
  const path = join(root, CLOUDFLARE_IDS_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, after);
  return true;
}
