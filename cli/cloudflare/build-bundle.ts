// `bun run build:bundle`: the release's Worker bundle (cli/bundle.ts) into build/bundle/:
// remy-id-worker.json.gz and its .sha256. The release workflow attaches both beside the binaries;
// `remy-id self-host` deploys them to an operator's own Cloudflare account.
//
//   bun run build:bundle                    → build/bundle/
//   bun run build:bundle -- --outdir <dir>
//
// Target-neutral by construction: a copy of this checkout's sources (build/bundle/src/) without
// remy-id.instance.json, its state or void.lock.json, built by Void (`vp build`) with a placeholder
// instance compiled in. What the build says Cloudflare must be told (dist/ssr/wrangler.json, Void's
// Build Output) becomes the bundle's settings, with every value of the placeholder instance's
// target swapped for a placeholder ({{worker}}, {{d1.id}}, {{queue:notices}}, …), and the build
// stops if any is left. The Worker reads its real instance from a var at run time
// (src/lib/worker-site.ts), so the placeholder compiled in is never used.
//
// Each asset's hash is Cloudflare's (BLAKE3 of its base64 and extension, as Void and wrangler
// compute it), so an install uploads only what the account doesn't hold yet.
import { createHasher } from "blake3-jit";
import mime from "mime";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import { REMY_ID_QUEUES, deriveTarget } from "../../src/lib/setup/deploy-targets";
import { INSTANCE_FILE, parseInstance } from "../../src/lib/setup/instance";
import { buildStamp } from "./build-stamp";
import {
  BUNDLE_FILE,
  BUNDLE_FORMAT,
  EMAIL_FROM_VAR,
  SEND_EMAIL_BINDING,
  WorkerBundleSchema,
  highestFloor,
  migrationUpgradeFrom,
  sha256Hex,
} from "./bundle";
import type { JsonObject, WorkerBundle } from "./bundle";
import { WORKER_INSTANCE_VAR, WORKER_TARGET_VAR } from "../../src/lib/setup/deploy-targets";

/** The instance the bundle's build carries: nobody's. The Worker reads its own from a var. */
export const PLACEHOLDER_INSTANCE_SETTINGS = {
  service: "remy-id",
  domain: "example.invalid",
  environments: [{ name: "release", protected: false }],
  // The build's rate-limit ids stay the plain 1001–1007, so `{{ratelimit:<id>}}` adds only the
  // install's own block and environment (cli/bundle.ts).
  rateLimitOffset: 0,
} as const;
const PLACEHOLDER_INSTANCE = parseInstance(
  PLACEHOLDER_INSTANCE_SETTINGS,
  "the bundle's placeholder",
);
const NEUTRAL = deriveTarget("release", PLACEHOLDER_INSTANCE);

/** What the copy leaves out: the instance and its state, the lock, and what the build never reads. */
const LEFT_OUT = [
  INSTANCE_FILE,
  "instance-state/",
  "void.lock.json",
  "mise.toml",
  "clients/",
  ".claude/",
  ".github/",
  "tests/",
  "plans/",
];

/** Asset files Void never uploads (its cloudflareAssetIgnore); `_headers` goes in the settings. */
function ignoredAsset(rel: string): boolean {
  const name = basename(rel);
  return (
    rel === "_headers" ||
    rel === "_redirects" ||
    rel === ".assetsignore" ||
    name === ".DS_Store" ||
    name === ".git" ||
    name.startsWith(".env") ||
    name.startsWith(".dev.vars") ||
    name === ".npmrc" ||
    name.startsWith(".yarnrc")
  );
}

function filesUnder(dir: string): Array<string> {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

/** Cloudflare's asset hash: the first 32 hex digits of BLAKE3(base64(bytes) + extension). */
export function cloudflareAssetHash(bytes: Uint8Array, extension: string): string {
  const hasher = createHasher();
  hasher.update(new TextEncoder().encode(Buffer.from(bytes).toString("base64")));
  hasher.update(new TextEncoder().encode(extension.replace(/^\./, "")));
  return Buffer.from(hasher.finalize().subarray(0, 16)).toString("hex");
}

/** The Content-Type an asset is uploaded with, as Void sends it. */
function assetContentType(path: string): string {
  const type = mime.getType(path);
  if (type === null) {
    return "application/null";
  }
  return type.startsWith("text/") ? `${type}; charset=utf-8` : type;
}

const MODULE_TYPES: Readonly<Record<string, string>> = {
  esm: "application/javascript+module",
  cjs: "application/javascript",
  wasm: "application/wasm",
  text: "text/plain",
  data: "application/octet-stream",
  json: "text/plain",
  sourcemap: "application/source-map",
};

const WranglerSchema = z.looseObject({
  name: z.string(),
  main: z.string(),
  compatibility_date: z.string(),
  compatibility_flags: z.array(z.string()).default([]),
  observability: z.record(z.string(), z.json()).optional(),
  analytics_engine_datasets: z
    .array(z.object({ binding: z.string(), dataset: z.string() }))
    .default([]),
  routes: z
    .array(z.object({ pattern: z.string(), custom_domain: z.boolean().optional() }))
    .default([]),
  d1_databases: z
    .array(z.looseObject({ binding: z.string(), database_name: z.string() }))
    .default([]),
  kv_namespaces: z.array(z.looseObject({ binding: z.string() })).default([]),
  workers_dev: z.boolean().default(true),
  preview_urls: z.boolean().default(false),
  ratelimits: z
    .array(
      z.object({
        name: z.string(),
        namespace_id: z.string(),
        simple: z.object({ limit: z.number(), period: z.number() }),
      }),
    )
    .default([]),
  triggers: z.object({ crons: z.array(z.string()).default([]) }).default({ crons: [] }),
  vars: z.record(z.string(), z.json()).default({}),
  assets: z
    .looseObject({
      binding: z.string().optional(),
      not_found_handling: z.string().optional(),
      html_handling: z.string().optional(),
      run_worker_first: z.json().optional(),
    })
    .optional(),
  queues: z
    .object({
      producers: z.array(z.object({ queue: z.string(), binding: z.string() })).default([]),
      consumers: z
        .array(
          z.object({
            queue: z.string(),
            max_batch_size: z.number().optional(),
            max_batch_timeout: z.number().optional(),
            max_concurrency: z.number().optional(),
            max_retries: z.number().optional(),
            retry_delay: z.number().optional(),
          }),
        )
        .default([]),
    })
    .default({ producers: [], consumers: [] }),
});

const BuildOutputSchema = z.looseObject({
  manifest: z.object({
    mainModule: z.string(),
    modules: z.record(z.string(), z.object({ type: z.string() })),
  }),
});

/** Keys the bundle knows how to tell Cloudflare; anything else in the build stops it. */
const KNOWN_KEYS = new Set([
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "observability",
  "analytics_engine_datasets",
  "routes",
  "d1_databases",
  "kv_namespaces",
  "workers_dev",
  "preview_urls",
  "ratelimits",
  "triggers",
  "vars",
  "assets",
  "queues",
  "no_bundle",
  "rules",
]);

function fail(message: string): never {
  process.stderr.write(`\n${message}\n`);
  process.exit(1);
}

/** The bundle from a Void build of the placeholder instance (`build` holds dist/ and .cloudflare/). */
export function bundleFromBuild(
  build: string,
  stamp: { version: string; commit: string },
  migrationsDir: string,
): WorkerBundle {
  const wrangler = WranglerSchema.parse(
    JSON.parse(readFileSync(join(build, "dist", "ssr", "wrangler.json"), "utf8")),
  );
  const unknownKeys = Object.keys(wrangler).filter((key) => !KNOWN_KEYS.has(key));
  if (unknownKeys.length > 0) {
    fail(
      `The build asks Cloudflare for ${unknownKeys.join(", ")}, which the bundle doesn't carry yet: teach cli/build-bundle.ts and cli/bundle-deploy.ts.`,
    );
  }
  if (wrangler.name !== NEUTRAL.worker) {
    fail(`The build's Worker is ${wrangler.name}, not the placeholder's ${NEUTRAL.worker}.`);
  }
  const outputDir = join(build, ".cloudflare", "output", "v1", "workers", "default");
  const output = BuildOutputSchema.parse(
    JSON.parse(readFileSync(join(outputDir, "worker.config.json"), "utf8")),
  );

  const bindings: Array<JsonObject> = [];
  for (const dataset of wrangler.analytics_engine_datasets) {
    if (dataset.dataset !== NEUTRAL.dataset) {
      fail(`The dataset ${dataset.dataset} is not the target's (${NEUTRAL.dataset}).`);
    }
    bindings.push({ type: "analytics_engine", name: dataset.binding, dataset: "{{dataset}}" });
  }
  if (wrangler.d1_databases.length !== 1 || wrangler.kv_namespaces.length !== 1) {
    fail("The bundle knows one D1 database and one KV namespace per target.");
  }
  for (const db of wrangler.d1_databases) {
    if (db.database_name !== NEUTRAL.database.name) {
      fail(`The D1 database ${db.database_name} is not the target's (${NEUTRAL.database.name}).`);
    }
    bindings.push({ type: "d1", name: db.binding, id: "{{d1.id}}" });
  }
  for (const kv of wrangler.kv_namespaces) {
    bindings.push({ type: "kv_namespace", name: kv.binding, namespace_id: "{{kv.id}}" });
  }
  const queues = new Set<string>(REMY_ID_QUEUES);
  for (const producer of wrangler.queues.producers) {
    if (!queues.has(producer.queue)) {
      fail(`The queue ${producer.queue} is not in REMY_ID_QUEUES (src/lib/deploy-targets.ts).`);
    }
    bindings.push({
      type: "queue",
      name: producer.binding,
      queue_name: `{{queue:${producer.queue}}}`,
    });
  }
  for (const limit of wrangler.ratelimits) {
    bindings.push({
      type: "ratelimit",
      name: limit.name,
      namespace_id: `{{ratelimit:${limit.namespace_id}}}`,
      simple: limit.simple,
    });
  }
  for (const [name, value] of Object.entries(wrangler.vars)) {
    if (name === WORKER_TARGET_VAR || name === EMAIL_FROM_VAR || name === WORKER_INSTANCE_VAR) {
      continue; // the install's own (cli/bundle.ts installBindings)
    }
    bindings.push({ type: "plain_text", name, text: String(value) });
  }
  if (wrangler.assets?.binding) {
    bindings.push({ type: "assets", name: wrangler.assets.binding });
  }
  if (bindings.some((b) => b.name === SEND_EMAIL_BINDING)) {
    fail(`${SEND_EMAIL_BINDING} is the install's own binding.`);
  }

  const customDomain = wrangler.routes.some(
    (route) => route.custom_domain === true && route.pattern === NEUTRAL.host,
  );
  if (wrangler.routes.length !== (customDomain ? 1 : 0)) {
    fail(`The bundle knows one route: the target's custom domain (${NEUTRAL.host}).`);
  }

  // Modules: Void's Build Output manifest (what `void deploy` uploads), from its bundle folder.
  const modules = Object.entries(output.manifest.modules).map(([name, { type }]) => {
    const contentType = MODULE_TYPES[type];
    if (!contentType) {
      fail(`The module ${name} is of type ${type}, which the bundle doesn't carry yet.`);
    }
    return {
      name,
      contentType,
      content: readFileSync(join(outputDir, "bundle", name)).toString("base64"),
    };
  });

  // Static assets, and `_headers` as the assets' routing settings.
  const assetsDir = join(outputDir, "assets");
  const headersPath = join(assetsDir, "_headers");
  const assets = filesUnder(assetsDir)
    .map((path) => ({ path, rel: relative(assetsDir, path).split("\\").join("/") }))
    .filter(({ rel }) => !ignoredAsset(rel))
    .map(({ path, rel }) => {
      const bytes = new Uint8Array(readFileSync(path));
      return {
        path: `/${rel}`,
        hash: cloudflareAssetHash(bytes, extname(path)),
        size: bytes.byteLength,
        contentType: assetContentType(path),
        content: Buffer.from(bytes).toString("base64"),
      };
    })
    .sort((x, y) => x.path.localeCompare(y.path));
  const assetsConfig: JsonObject = {
    ...(wrangler.assets?.html_handling ? { html_handling: wrangler.assets.html_handling } : null),
    ...(wrangler.assets?.not_found_handling
      ? { not_found_handling: wrangler.assets.not_found_handling }
      : null),
    ...(wrangler.assets?.run_worker_first === undefined
      ? null
      : { run_worker_first: wrangler.assets.run_worker_first }),
    ...(existsSync(headersPath) ? { _headers: readFileSync(headersPath, "utf8") } : null),
  };

  const migrations = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort((x, y) => Number(x.split("_")[0]) - Number(y.split("_")[0]) || x.localeCompare(y))
    .map((name) => {
      const sql = readFileSync(join(migrationsDir, name), "utf8");
      return { name, sql, upgradeFrom: migrationUpgradeFrom(sql) };
    });

  const bundle: WorkerBundle = {
    format: BUNDLE_FORMAT,
    version: stamp.version,
    commit: stamp.commit,
    upgradeFrom: highestFloor(migrations),
    script: {
      mainModule: output.manifest.mainModule,
      compatibilityDate: wrangler.compatibility_date,
      compatibilityFlags: wrangler.compatibility_flags,
      bindings,
      observability: wrangler.observability ?? null,
      assetsConfig,
    },
    triggers: {
      crons: wrangler.triggers.crons,
      workersDev: wrangler.workers_dev,
      previewUrls: wrangler.preview_urls,
      customDomain,
      consumers: wrangler.queues.consumers.map((c) => ({
        queue: c.queue,
        settings: {
          ...(c.max_batch_size === undefined ? null : { batch_size: c.max_batch_size }),
          ...(c.max_retries === undefined ? null : { max_retries: c.max_retries }),
          ...(c.max_batch_timeout === undefined
            ? null
            : { max_wait_time_ms: c.max_batch_timeout * 1000 }),
          ...(c.max_concurrency === undefined ? null : { max_concurrency: c.max_concurrency }),
          ...(c.retry_delay === undefined ? null : { retry_delay: c.retry_delay }),
        },
      })),
    },
    modules,
    assets,
    migrations,
  };

  // Nothing of the placeholder target may be left in what Cloudflare is told.
  const told = JSON.stringify({ script: bundle.script, triggers: bundle.triggers });
  for (const value of [NEUTRAL.host, NEUTRAL.database.name, NEUTRAL.kvTitle, ...NEUTRAL.queues]) {
    if (told.includes(value)) {
      fail(`The bundle's settings still name the placeholder target (${value}).`);
    }
  }
  return WorkerBundleSchema.parse(bundle);
}

function flag(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function run(cmd: Array<string>, cwd: string, env: Record<string, string | undefined>) {
  const done = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (done.exitCode !== 0) {
    fail(`${cmd.slice(1).join(" ")} failed:\n${done.stdout.toString()}${done.stderr.toString()}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const root = join(import.meta.dir, "..", "..");
  const outdir = join(root, flag(args, "--outdir") ?? "build/bundle");
  const scratch = join(root, "build", "bundle-src");
  const stamp = buildStamp(root);
  process.stdout.write(
    `${BUNDLE_FILE} ${stamp.version} (${stamp.commit || "commit unknown"}) → ${outdir}\n`,
  );

  // 1. A copy of the sources, without the instance, its state or the lock.
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  const listed = execFileSync("git", ["ls-files", "-c"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file && !LEFT_OUT.some((out) => file === out || file.startsWith(out)));
  for (const file of listed) {
    const from = join(root, file);
    if (!existsSync(from) || statSync(from).isDirectory()) {
      continue;
    }
    mkdirSync(dirname(join(scratch, file)), { recursive: true });
    cpSync(from, join(scratch, file));
  }
  writeFileSync(
    join(scratch, INSTANCE_FILE),
    `${JSON.stringify(PLACEHOLDER_INSTANCE_SETTINGS, null, 2)}\n`,
  );
  symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"), "dir");

  // 2. Void's build of it, with nothing of a target in the environment.
  const env: Record<string, string | undefined> = { ...process.env, REMY_ID_COMMIT: stamp.commit };
  for (const name of ["REMY_ID_TARGET", "REMY_ID_INSTANCE", "REMY_ID_VAULT", "FNOX_PROFILE"]) {
    delete env[name];
  }
  process.stdout.write("...  building the Worker with the placeholder instance\n");
  run([process.execPath, "run", "messages"], scratch, env);
  run([process.execPath, "x", "vp", "build", "--logLevel", "warn"], scratch, env);

  // 3. The bundle.
  const bundle = bundleFromBuild(scratch, stamp, join(scratch, "src", "db", "migrations"));
  const bytes = gzipSync(JSON.stringify(bundle), { level: 9 });
  mkdirSync(outdir, { recursive: true });
  writeFileSync(join(outdir, BUNDLE_FILE), bytes);
  const digest = sha256Hex(bytes);
  writeFileSync(join(outdir, `${BUNDLE_FILE}.sha256`), `${digest}  ${BUNDLE_FILE}\n`);
  rmSync(scratch, { recursive: true, force: true });
  process.stdout.write(
    `ok   ${BUNDLE_FILE} (${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB): ${bundle.modules.length} modules, ${bundle.assets.length} assets, ${bundle.migrations.length} migrations${bundle.upgradeFrom ? `, upgrades from ${bundle.upgradeFrom}` : ""}\n`,
  );
  process.stdout.write(`ok   ${BUNDLE_FILE}.sha256 (${digest})\n`);
}

if (import.meta.main) {
  await main();
}
