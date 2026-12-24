// Writes src/lib/cloudflare-ids.ts: the D1 and KV ids each target's names resolve to on
// Cloudflare. Only this module writes that file (the deploy records what it looked up by name,
// removing an environment clears its entry), always in the same form, so `vp check` and
// tests/deploy-targets.test.ts see a file a person could have formatted.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLOUDFLARE_IDS } from "../src/lib/cloudflare-ids";
import { DEPLOY_TARGET_NAMES } from "../src/lib/deploy-targets";
import type { CloudflareIds, DeployTargetName } from "../src/lib/deploy-targets";
import { checkoutRoot } from "./runtime";

export type CloudflareIdsRecord = Readonly<Partial<Record<DeployTargetName, CloudflareIds>>>;

export const CLOUDFLARE_IDS_FILE = "src/lib/cloudflare-ids.ts";

const HEADER = `// The D1 database and KV namespace ids Cloudflare gave each target's names (src/lib/deploy-targets.ts
// derives the names). Written by the Setup CLI, never by hand (cli/cloudflare-ids.ts): before each
// deploy it looks the names up on Cloudflare and records what they resolve to, and removing an
// environment clears its entry. Commit it when it changes.
//
// Why every command needs them, not only a deploy: void.lock.json holds whichever target ran last,
// and Void keeps an id it recorded unless void.config.ts names one (reference/config.md,
// \`cloudflare\`). Without the active target's ids here, a command on one target could carry the
// other target's D1 id under its own database name. Production never switches: its deploy stops
// when Cloudflare's database of that name has another id than the one below.
import type { CloudflareIds, DeployTargetName } from "./deploy-targets";

export const CLOUDFLARE_IDS: Readonly<Partial<Record<DeployTargetName, CloudflareIds>>> = {
`;

/** The file's whole text for these ids (targets in DEPLOY_TARGET_NAMES order, empty ones left out). */
export function renderCloudflareIds(record: CloudflareIdsRecord): string {
  const lines: Array<string> = [];
  for (const name of DEPLOY_TARGET_NAMES) {
    const ids = record[name];
    const fields = [
      ids?.database ? `    database: "${ids.database}",` : null,
      ids?.kv ? `    kv: "${ids.kv}",` : null,
    ].filter((line): line is string => line !== null);
    if (fields.length > 0) {
      lines.push(`  ${name}: {`, ...fields, "  },");
    }
  }
  return `${HEADER}${lines.join("\n")}${lines.length > 0 ? "\n" : ""}};\n`;
}

/** The record with one target's ids replaced (an empty value drops that id). */
export function withTargetIds(
  record: CloudflareIdsRecord,
  name: DeployTargetName,
  ids: CloudflareIds,
): CloudflareIdsRecord {
  const next: Partial<Record<DeployTargetName, CloudflareIds>> = { ...record };
  const clean: CloudflareIds = {
    ...(ids.database ? { database: ids.database } : null),
    ...(ids.kv ? { kv: ids.kv } : null),
  };
  if (clean.database || clean.kv) {
    next[name] = clean;
  } else {
    delete next[name];
  }
  return next;
}

/** In-process view of the file: what this run last wrote (the import is read once at start). */
let current: CloudflareIdsRecord = CLOUDFLARE_IDS;

export function recordedIds(name: DeployTargetName): CloudflareIds {
  return current[name] ?? {};
}

/**
 * Records one target's ids; returns true when the file changed. The remy-id binary outside a
 * checkout keeps them for this run only: it carries the ids it was built with, and has no file.
 */
export function recordIds(
  name: DeployTargetName,
  ids: CloudflareIds,
  root = checkoutRoot(),
): boolean {
  const next = withTargetIds(current, name, ids);
  const before = renderCloudflareIds(current);
  const after = renderCloudflareIds(next);
  current = next;
  if (before === after || root === null) {
    return false;
  }
  writeFileSync(join(root, CLOUDFLARE_IDS_FILE), after);
  return true;
}
