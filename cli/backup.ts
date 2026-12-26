// `bun run backup -- --target <name> [--out <folder>]` (`remy-id backup`): the target's D1 database
// exported as SQL to a timestamped file, through Cloudflare's D1 export (cli/cloudflare-deploy.ts
// exportD1), from a checkout or the binary alike. The file holds every account and session row, so
// it is written readable by its owner only, in `.remy-id/backups/` beside the instance file
// (`.remy-id/` is never committed) unless --out names another folder.
//
// Removing an unprotected environment's data backs it up first (cli/remove-all.ts), unless
// `--no-backup` says not to. Restoring is in docs/operations.md: D1 Time Travel to a minute in the
// last 30 days, or this file into an empty database.
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DeployTarget } from "../server/lib/setup/deploy-targets";
import { cliTarget, say, stop } from "./lib/_lib";
import { recordedIds } from "./cloudflare/cloudflare-ids";
import { cloudflareApi } from "./cloudflare/cloudflare-api";
import type { CfApi } from "./cloudflare/cloudflare-api";
import { exportD1 } from "./cloudflare/cloudflare-deploy";
import { findDatabases } from "./cloudflare/environment";
import { ENV_STORE_DIR, shownPath } from "./lib/env-store";
import { instanceHome } from "./lib/instance-file";
import { answerHelpOrVersion } from "./lib/remy-id-commands";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Where backups go by default: `.remy-id/backups/` beside the instance file. */
export function backupsDir(): string {
  return join(instanceHome() ?? process.cwd(), ENV_STORE_DIR, "backups");
}

/** `remy-id-db-20261224T101500Z.sql`: the database's name and the time, in UTC. */
export function backupFileName(target: DeployTarget, now: Date): string {
  const stamp = now
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${target.database.name}-${stamp}.sql`;
}

export type BackupResult =
  | { readonly kind: "saved"; readonly path: string; readonly bytes: number }
  | { readonly kind: "none"; readonly detail: string };

/**
 * Exports the target's D1 database into `dir`. "none" when the target has no database (nothing to
 * keep); throws when Cloudflare can't export it.
 */
export async function backupDatabase(
  api: CfApi,
  target: DeployTarget,
  dir: string,
  options: { now?: Date; fetchImpl?: FetchLike; pollMs?: number } = {},
): Promise<BackupResult> {
  let databaseId = recordedIds(target.name).database ?? null;
  const fromRecorded = databaseId !== null;
  if (!databaseId) {
    const found = await findDatabases(api, target);
    if (found.error) {
      throw new Error(`can't list the D1 databases: ${found.error}`);
    }
    databaseId = found.items[0]?.id ?? null;
  }
  if (!databaseId) {
    return { kind: "none", detail: `no D1 database ${target.database.name} on Cloudflare` };
  }
  const exportOpts = {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : null),
    ...(options.pollMs === undefined ? null : { pollMs: options.pollMs }),
  };
  let sql: string;
  try {
    ({ sql } = await exportD1(api, databaseId, exportOpts));
  } catch (error) {
    if (!fromRecorded) {
      throw error;
    }
    // Recorded ID may be stale if the database was recreated; fall back to looking it up by name.
    const found = await findDatabases(api, target);
    const lookedUp = found.items[0]?.id ?? null;
    if (!lookedUp || lookedUp === databaseId) {
      throw error;
    }
    ({ sql } = await exportD1(api, lookedUp, exportOpts));
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const baseName = backupFileName(target, options.now ?? new Date());
  let path = join(dir, baseName);
  for (let suffix = 2; existsSync(path); suffix++) {
    path = join(dir, baseName.replace(/\.sql$/, `-${suffix}.sql`));
  }
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, sql, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Windows keeps its own permissions.
  }
  renameSync(tmp, path);
  return { kind: "saved", path, bytes: Buffer.byteLength(sql) };
}

/** `bun run backup` / `remy-id backup`. */
export async function backupMain(args: ReadonlyArray<string> = process.argv.slice(2)) {
  if (answerHelpOrVersion("setup", args)) {
    return;
  }
  const outIndex = args.indexOf("--out");
  const unknown = args.filter((arg, i) => arg !== "--out" && i !== outIndex + 1);
  if (unknown.length > 0 || (outIndex >= 0 && !args[outIndex + 1])) {
    stop(`Unknown backup option: ${unknown.join(" ") || "--out needs a folder"}.`);
  }
  const target = cliTarget();
  const api = cloudflareApi();
  if (!api) {
    stop(
      "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing (they come from the secrets store).",
    );
  }
  const dir = outIndex >= 0 ? resolve(args[outIndex + 1] ?? ".") : backupsDir();
  say(`...  exporting ${target.database.name} (${target.name}); D1 holds other queries meanwhile`);
  const result = await backupDatabase(api, target, dir).catch((error: unknown) =>
    stop(`The backup failed: ${error instanceof Error ? error.message : String(error)}`),
  );
  if (result.kind === "none") {
    say(`--   nothing to back up: ${result.detail}`);
    return;
  }
  say(
    `ok   ${shownPath(result.path)} (${(result.bytes / 1024).toFixed(1)} KiB, readable by you only). Restoring: https://${target.host}/docs/run-your-own#backups-and-restore`,
  );
}

if (import.meta.main) {
  await backupMain();
}
