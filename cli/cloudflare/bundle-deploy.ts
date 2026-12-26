// Deploying a release bundle (cli/bundle.ts) to the runner's target, through Cloudflare's API
// (cli/cloudflare-deploy.ts): what `bun run deploy` does with Void from a checkout, for the remy-id
// binary outside one (`remy-id deploy`, the walk's first-deploy step under `remy-id self-host`).
// The same command later updates: only the migrations the database hasn't run, the secrets on the
// Worker kept (never a new BETTER_AUTH_SECRET), its data untouched.
//
//   1. The bundle: REMY_ID_BUNDLE (self-host checked it), else the release matching this binary's
//      version from GitHub, checked against its sha256.
//   2. Before: the Worker's state, as `bun run deploy` checks it (cli/deploy.ts preflight).
//   3. The ids: the target's D1 and KV looked up by name, created for a new environment (the same
//      rules as a checkout's deploy: cli/environment.ts resolveStorage).
//   4. The database: the release it runs (runtime_setting), the update plan (cli/bundle.ts
//      planUpdate: never back, never past a contract step's floor), then the pending migrations.
//   5. Queues, assets, the Worker (a new Worker gets the store's BETTER_AUTH_SECRET and
//      ADMIN_EMAILS with its first upload, so it never runs with another), triggers and consumers.
//   6. The release recorded in the database; smoke when asked.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { INSTANCE } from "../../src/lib/setup/instance";
import type { DeployTarget } from "../../src/lib/setup/deploy-targets";
import { cliTarget, cliVault, say, targetCmd } from "../lib/_lib";
import {
  BUNDLE_FILE,
  fillObject,
  installBindings,
  planUpdate,
  readBundle,
  shaFileHash,
} from "./bundle";
import type { WorkerBundle } from "./bundle";
import { recordedIds } from "./cloudflare-ids";
import { cloudflareApi } from "./cloudflare-api";
import type { CfApi } from "./cloudflare-api";
import {
  CloudflareStepError,
  apiD1,
  appliedMigrations,
  applyMigrations,
  deleteWorkerDomain,
  deleteWorkerSecret,
  ensureQueues,
  listWorkerSecrets,
  publishConsumers,
  publishTriggers,
  readInstalledRelease,
  recordInstalledRelease,
  uploadAssets,
  uploadWorker,
} from "./cloudflare-deploy";
import { findDatabases, findDomains } from "./environment";
import type { VoidResult } from "./environment";
import { ENV_STORE_DIR } from "../lib/env-store";
import { instanceHome } from "../lib/instance-file";
import { BUNDLE_ENV, COMPILED, cliVersion } from "../lib/runtime";

/** Where releases are downloaded from: `<this>/v<version>/<asset>`. */
export const RELEASES_URL = "https://github.com/joeblew999/remy-id/releases/download";
/** Another place to download releases from: for tests only. */
export const RELEASES_URL_ENV = "REMY_ID_RELEASES_URL";

/** Secrets a new Worker gets with its first upload, from the target's store, when it holds them. */
const FIRST_SECRETS = ["BETTER_AUTH_SECRET", "ADMIN_EMAILS"] as const;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** A bundle file and its sha256: `<file>.sha256` beside it, or `sha256` given. */
export function loadBundleFile(path: string, sha256?: string): WorkerBundle {
  const file = resolve(path);
  if (!existsSync(file)) {
    throw new Error(`No bundle at ${file}`);
  }
  const shaPath = `${file}.sha256`;
  const expected =
    sha256 ?? (existsSync(shaPath) ? shaFileHash(readFileSync(shaPath, "utf8")) : null);
  if (!expected) {
    throw new Error(
      `No sha256 for ${basename(file)}: put the release's ${BUNDLE_FILE}.sha256 beside it, or pass --sha256 <hash>.`,
    );
  }
  return readBundle(new Uint8Array(readFileSync(file)), expected);
}

/**
 * Downloads the release's bundle and its sha256 into `dir` (`.remy-id/releases/` beside the
 * instance file), checks it, and returns its path.
 */
export async function downloadReleaseBundle(
  version: string,
  dir: string,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const base = ((COMPILED ? "" : process.env[RELEASES_URL_ENV]?.trim()) || RELEASES_URL).replace(
    /\/$/,
    "",
  );
  const url = `${base}/v${version}/${BUNDLE_FILE}`;
  const get = async (from: string) => {
    const res = await fetchImpl(from, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
    if (!res.ok) {
      throw new Error(
        `${from} answered HTTP ${res.status}: release ${version} has no Worker bundle (releases carry one from the one after 0.1.0). Pass --bundle <file> to use one you have.`,
      );
    }
    return new Uint8Array(await res.arrayBuffer());
  };
  const shaText = new TextDecoder().decode(await get(`${url}.sha256`));
  const expected = shaFileHash(shaText);
  if (!expected) {
    throw new Error(`${url}.sha256 holds no sha256`);
  }
  const bytes = await get(url);
  readBundle(bytes, expected);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `remy-id-worker-${version}.json.gz`);
  writeFileSync(path, bytes);
  writeFileSync(`${path}.sha256`, `${expected}  ${basename(path)}\n`);
  return path;
}

/** Where downloaded releases are kept: `.remy-id/releases/` beside the instance file. */
export function releasesDir(): string {
  return join(instanceHome() ?? process.cwd(), ENV_STORE_DIR, "releases");
}

/** The bundle this run deploys: REMY_ID_BUNDLE's, else this binary's release, downloaded. */
export async function resolveBundle(): Promise<WorkerBundle> {
  const named = process.env[BUNDLE_ENV]?.trim();
  if (named) {
    return loadBundleFile(named);
  }
  const version = cliVersion();
  say(`...  downloading release ${version}'s Worker bundle`);
  const path = await downloadReleaseBundle(version, releasesDir());
  process.env[BUNDLE_ENV] = path;
  return loadBundleFile(path);
}

/** The target's D1 id: the one recorded, else looked up by name. */
async function databaseIdOf(api: CfApi, target: DeployTarget): Promise<string> {
  const recorded = recordedIds(target.name).database;
  if (recorded) {
    return recorded;
  }
  const found = await findDatabases(api, target);
  const id = found.items[0]?.id;
  if (!id) {
    throw new CloudflareStepError(
      `no D1 database ${target.database.name} on Cloudflare${found.error ? ` (${found.error})` : ""}`,
    );
  }
  return id;
}

/** D1 of the runner's target through Cloudflare's API (`void db execute --remote` outside a checkout). */
export function targetApiD1(api: CfApi) {
  const target = cliTarget();
  return apiD1(api, () => databaseIdOf(api, target));
}

/**
 * The Void commands remove-all runs on a Worker (`secret list`, `secret delete`, `domain delete`),
 * through Cloudflare's API outside a checkout (cli/environment.ts removeDeployment).
 */
const voidResult = (ok: boolean, out: string, err = ""): VoidResult => ({ ok, out, err });

export function apiVoidCommands(
  api: CfApi,
  target: DeployTarget,
): (args: ReadonlyArray<string>) => Promise<VoidResult> {
  return async (args) => {
    const [noun, verb, name = ""] = args;
    try {
      if (noun === "secret" && verb === "list") {
        const listed = await listWorkerSecrets(api, target.worker);
        return "names" in listed
          ? voidResult(true, listed.names.join("\n"))
          : voidResult(false, "", listed.error);
      }
      if (noun === "secret" && verb === "delete") {
        return (await deleteWorkerSecret(api, target.worker, name))
          ? voidResult(true, "")
          : voidResult(false, "", `${name} not found`);
      }
      if (noun === "domain" && verb === "delete") {
        const domains = await findDomains(api, target);
        const domain = domains.items.find((d) => d.name === name && d.service === target.worker);
        if (!domain) {
          return voidResult(
            false,
            "",
            domains.error ?? `${name} is not attached to ${target.worker}`,
          );
        }
        await deleteWorkerDomain(api, domain.id);
        return voidResult(true, "");
      }
    } catch (error) {
      return voidResult(false, "", error instanceof Error ? error.message : String(error));
    }
    return voidResult(false, "", `void ${args.join(" ")} has no API form outside a checkout`);
  };
}

export interface BundleDeployOptions {
  /** The Worker's state before (cli/deploy.ts preflight read it): a new one gets its first secrets. */
  readonly newWorker: boolean;
  /** `--from <version>`: the release an unrecorded database runs (cli/bundle.ts planUpdate). */
  readonly from?: string | null;
}

/**
 * Steps 3 to 6 above, on a target whose ids are recorded (cli/deploy.ts recordStorageIds ran).
 * Returns false (having said why) when it stops.
 */
export async function deployBundle(options: BundleDeployOptions): Promise<boolean> {
  const target = cliTarget();
  const api = cloudflareApi();
  if (!api) {
    say("\n!!   CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing: can't deploy.");
    return false;
  }
  try {
    const bundle = await resolveBundle();
    say(
      `ok   release ${bundle.version} (${bundle.commit || "commit unknown"}): ${bundle.modules.length} modules, ${bundle.assets.length} assets, ${bundle.migrations.length} migrations`,
    );
    const ids = recordedIds(target.name);
    if (!ids.database || !ids.kv) {
      say(
        `\n!!   ${target.name}'s D1 and KV ids are not recorded: run ${targetCmd("bun run deploy")} again.`,
      );
      return false;
    }
    const databaseId = ids.database;

    // The database: which release it runs, what is pending, and whether this one may run on it.
    const applied = await appliedMigrations(api, databaseId);
    const installed = await readInstalledRelease(api, databaseId);
    const plan = planUpdate(bundle, applied, installed, options.from ?? null);
    if (!plan.ok) {
      say(`\n!!   ${plan.problem}`);
      return false;
    }
    say(
      installed
        ? `ok   ${target.name} runs release ${installed.version}: updating to ${bundle.version}`
        : plan.fresh
          ? `ok   a new database: release ${bundle.version} from nothing`
          : `--   the release ${target.name} runs is not recorded (a checkout deployed it): updating to ${bundle.version}`,
    );
    if (plan.pending.length === 0) {
      say("ok   no migrations to run: the database is up to date");
    } else {
      say(`...  ${plan.pending.length} migration(s) to run, before the new Worker goes live`);
      await applyMigrations(api, databaseId, plan.pending, say);
    }

    // Queues, then the Worker that binds them, then what calls it.
    await ensureQueues(api, target.queues, say);
    const assetsJwt = await uploadAssets(api, target.worker, bundle.assets);
    say(`ok   static assets (${bundle.assets.length} files; Cloudflare keeps the ones it has)`);
    const values = { instance: INSTANCE, target, databaseId, kvId: ids.kv };
    const firstSecrets = options.newWorker
      ? FIRST_SECRETS.flatMap((name) => {
          const value = process.env[name]?.trim();
          return value ? [{ type: "secret_text", name, text: value }] : [];
        })
      : [];
    await uploadWorker(
      api,
      target.worker,
      {
        main_module: bundle.script.mainModule,
        compatibility_date: bundle.script.compatibilityDate,
        compatibility_flags: bundle.script.compatibilityFlags,
        bindings: [
          ...[...bundle.script.bindings, ...installBindings()].map((b) => fillObject(b, values)),
          ...firstSecrets,
        ],
        keep_bindings: ["secret_text", "secret_key"],
        assets: { jwt: assetsJwt, config: bundle.script.assetsConfig },
        ...(bundle.script.observability ? { observability: bundle.script.observability } : null),
      },
      bundle.modules,
    );
    say(
      `ok   Worker ${target.worker} uploaded and deployed (release ${bundle.version})${firstSecrets.length ? `, with ${firstSecrets.map((s) => s.name).join(" and ")} from ${cliVault().name}` : ", its secrets kept"}`,
    );
    await publishTriggers(api, target.worker, {
      workersDev: bundle.triggers.workersDev,
      previewUrls: bundle.triggers.previewUrls,
      crons: bundle.triggers.crons,
      domain: bundle.triggers.customDomain ? { host: target.host, zone: target.zone } : null,
    });
    say(
      `ok   workers.dev, ${bundle.triggers.customDomain ? `the domain ${target.host}, ` : ""}${bundle.triggers.crons.length} crons`,
    );
    await publishConsumers(
      api,
      target.worker,
      bundle.triggers.consumers.map((c) => ({ ...c, queueName: `${target.worker}-${c.queue}` })),
    );
    say(`ok   the Worker consumes its ${bundle.triggers.consumers.length} queues`);
    await recordInstalledRelease(
      api,
      databaseId,
      { version: bundle.version, commit: bundle.commit },
      "remy-id self-host",
    );
    say(`ok   recorded release ${bundle.version} in ${target.database.name}`);
    return true;
  } catch (error) {
    say(`\n!!   ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
