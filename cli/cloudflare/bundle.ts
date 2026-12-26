// The Worker bundle a release carries beside the binaries (plans/product.md stage 5): everything
// `remy-id self-host` needs to deploy Remy ID to an operator's own Cloudflare account without a
// checkout, Bun or Void. `bun run build:bundle` (cli/build-bundle.ts) makes it from a build of this
// checkout with a placeholder instance compiled in; the release workflow attaches it.
//
//   remy-id-worker.json.gz         gzip of one JSON document (WorkerBundleSchema below)
//   remy-id-worker.json.gz.sha256  its sha256 (`sha256sum` form), also in the release's SHA256SUMS
//
// The document holds the Worker's modules and static assets (base64, each asset with the hash
// Cloudflare's assets upload asks for), the D1 migrations, and what Cloudflare must be told: the
// bindings, compatibility settings, crons, queue consumers, observability and the assets' routing.
// Nothing in it belongs to one operator or target: every such value is a placeholder, filled in at
// install time from the operator's instance and the target's name (src/lib/deploy-targets.ts
// deriveTarget) and the D1 and KV ids Cloudflare gave them:
//
//   {{worker}} {{host}} {{zone}} {{target}} {{sender}} {{dataset}}
//   {{d1.name}} {{d1.id}} {{kv.title}} {{kv.id}}
//   {{queue:<name>}}       the target's queue (`<worker>-<name>`)
//   {{ratelimit:<id>}}     a rate-limit namespace id, offset by the instance's block and the
//                          target's position
//   {{instance}}           the operator's instance as JSON (the Worker's WORKER_INSTANCE_VAR)
//
// The Worker reads its instance from that var (src/lib/worker-site.ts), so one bundle serves every
// operator. A placeholder this program doesn't know stops the install: the bundle is newer than the
// binary.
//
// Upgrades: a migration whose file carries `-- remy-id:upgrade-from <version>` (a contract step:
// it drops what an older release still reads) may only run on a database a release at or after
// that version already runs on. The bundle names the highest such floor (`upgradeFrom`), and
// planUpdate() refuses to skip past it, naming the release to install first.
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import {
  REMY_ID_QUEUES,
  WORKER_INSTANCE_VAR,
  WORKER_TARGET_VAR,
} from "../../src/lib/setup/deploy-targets";
import type { DeployTarget } from "../../src/lib/setup/deploy-targets";
import { derivedRateLimitOffset } from "../../src/lib/setup/instance";
import type { Instance, InstanceSchema } from "../../src/lib/setup/instance";

/** A JSON value, as the bundle and Cloudflare's API carry it. */
export type JsonValue = z.core.util.JSONType;
/** A JSON object (a binding, the observability settings, the assets' routing). */
export type JsonObject = { [key: string]: JsonValue };
/** An instance in its file's form (remy-id.instance.json). */
export type InstanceFileForm = z.input<typeof InstanceSchema>;

/** The release asset's file name. */
export const BUNDLE_FILE = "remy-id-worker.json.gz";
/** The bundle format this program reads. */
export const BUNDLE_FORMAT = 1;
/** Void's sender var, which its email runtime reads (void.config.ts `email.from`). */
export const EMAIL_FROM_VAR = "__VOID_EMAIL_FROM";
/** Void's Email Sending binding. */
export const SEND_EMAIL_BINDING = "SEND_EMAIL";
/** The marker a contract migration carries: the lowest release it may upgrade from. */
export const UPGRADE_FROM_MARKER = "-- remy-id:upgrade-from";
/** Where the installed release is recorded in D1 (`runtime_setting`, src/db/schema/settings.ts). */
export const INSTALLED_RELEASE_KEY = "installed_release";

const Base64 = z.string();

const ModuleSchema = z.object({
  name: z.string().min(1),
  /** The Content-Type Cloudflare classifies a module by (application/javascript+module, …). */
  contentType: z.string().min(1),
  content: Base64,
});

const AssetSchema = z.object({
  /** Its path on the site (`/favicon.svg`). */
  path: z.string().startsWith("/"),
  /** Cloudflare's asset hash: the first 32 hex digits of BLAKE3(base64(bytes) + extension). */
  hash: z.string().regex(/^[0-9a-f]{32}$/),
  size: z.number().int().nonnegative(),
  contentType: z.string().min(1),
  content: Base64,
});

const MigrationSchema = z.object({
  /** The file name, as D1's `d1_migrations` table records it. */
  name: z.string().regex(/^\d+_[\w-]+\.sql$/),
  sql: z.string(),
  /** Its `-- remy-id:upgrade-from` version, when it is a contract step. */
  upgradeFrom: z.string().nullable(),
});

const ConsumerSchema = z.object({
  /** The queue's name in src/queues/ (the target's is `<worker>-<name>`). */
  queue: z.string().min(1),
  settings: z.object({
    batch_size: z.number().optional(),
    max_retries: z.number().optional(),
    max_wait_time_ms: z.number().optional(),
    max_concurrency: z.number().optional(),
    retry_delay: z.number().optional(),
  }),
});

const JsonObjectSchema = z.record(z.string(), z.json());
const BindingSchema = JsonObjectSchema.refine(
  (binding) => typeof binding.type === "string" && typeof binding.name === "string",
  "a binding has a type and a name",
);

export const WorkerBundleSchema = z.object({
  format: z.literal(BUNDLE_FORMAT),
  /** The release (package.json's version) and the commit it was built from. */
  version: z.string().min(1),
  commit: z.string(),
  /** The lowest installed release this one may upgrade (null: any). */
  upgradeFrom: z.string().nullable(),
  script: z.object({
    mainModule: z.string().min(1),
    compatibilityDate: z.string().min(1),
    compatibilityFlags: z.array(z.string()),
    /** The Worker's bindings in the script upload's form, with placeholders. */
    bindings: z.array(BindingSchema),
    observability: JsonObjectSchema.nullable(),
    /** The assets' routing (`not_found_handling`, `run_worker_first`, `_headers`). */
    assetsConfig: JsonObjectSchema,
  }),
  triggers: z.object({
    crons: z.array(z.string()),
    workersDev: z.boolean(),
    previewUrls: z.boolean(),
    /** The Worker answers on its address as a custom domain (`{{host}}` in `{{zone}}`). */
    customDomain: z.boolean(),
    consumers: z.array(ConsumerSchema),
  }),
  modules: z.array(ModuleSchema).min(1),
  assets: z.array(AssetSchema),
  migrations: z.array(MigrationSchema),
});

export type WorkerBundle = z.infer<typeof WorkerBundleSchema>;
export type BundleMigration = z.infer<typeof MigrationSchema>;
export type BundleConsumer = z.infer<typeof ConsumerSchema>;

/** The sha256 of `bytes`, in hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The hash a `.sha256` file (`sha256sum` form, or the bare hash) names; null when none. */
export function shaFileHash(text: string): string | null {
  const hash = text.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

/**
 * The bundle in `bytes`, checked: its sha256 must be `expectedSha256`, and the document must be a
 * bundle this program reads. Throws with what is wrong.
 */
export function readBundle(bytes: Uint8Array, expectedSha256: string): WorkerBundle {
  const actual = sha256Hex(bytes);
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(
      `the bundle's sha256 is ${actual}, not the ${expectedSha256} its release names: it is damaged or not the release's. Download it again.`,
    );
  }
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder().decode(gunzipSync(bytes)));
  } catch {
    throw new Error("the bundle is not a gzipped JSON document");
  }
  const format =
    typeof document === "object" && document !== null && "format" in document
      ? document.format
      : null;
  if (format !== BUNDLE_FORMAT) {
    throw new Error(
      `the bundle is format ${String(format)}, and this remy-id reads format ${BUNDLE_FORMAT}: use the remy-id of the bundle's release`,
    );
  }
  const parsed = WorkerBundleSchema.safeParse(document);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`the bundle is not one this remy-id reads (${problems})`);
  }
  return parsed.data;
}

/** A base64 string's bytes. */
export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const decoded = Buffer.from(text, "base64");
  const bytes = new Uint8Array(new ArrayBuffer(decoded.byteLength));
  bytes.set(decoded);
  return bytes;
}

// ── Placeholders ──────────────────────────────────────────────────────────────

const PLACEHOLDER = /\{\{([a-z0-9.:_-]+)\}\}/g;

/** What one install fills the placeholders with. */
export interface InstallValues {
  readonly instance: Instance;
  readonly target: DeployTarget;
  readonly databaseId: string;
  readonly kvId: string;
}

/** An instance in its file's form (remy-id.instance.json), defaults left out: the Worker's var. */
export function instanceFileForm(instance: Instance): InstanceFileForm {
  return {
    service: instance.service,
    domain: instance.domain,
    ...(instance.zone === instance.domain ? null : { zone: instance.zone }),
    environments: instance.environments.map((e) => ({ name: e.name, protected: e.protected })),
    ...(instance.workersDevSubdomain
      ? { workersDevSubdomain: instance.workersDevSubdomain }
      : null),
    ...(instance.secretsOrigin ? { secretsOrigin: instance.secretsOrigin } : null),
    secrets: { store: instance.secretsStore },
    ...(instance.privacyUrl ? { privacyUrl: instance.privacyUrl } : null),
    ...(instance.senderName === instance.service ? null : { senderName: instance.senderName }),
    ...(instance.rateLimitOffset === derivedRateLimitOffset(instance.service, instance.domain)
      ? null
      : { rateLimitOffset: instance.rateLimitOffset }),
  };
}

/** One placeholder's value for this install; throws on one this program doesn't know. */
export function placeholderValue(key: string, values: InstallValues): string {
  const { target, instance } = values;
  switch (key) {
    case "worker":
      return target.worker;
    case "host":
      return target.host;
    case "zone":
      return target.zone;
    case "target":
      return target.name;
    case "sender":
      return target.sender;
    case "dataset":
      return target.dataset;
    case "instance":
      return JSON.stringify(instanceFileForm(instance));
    case "d1.name":
      return target.database.name;
    case "d1.id":
      return values.databaseId;
    case "kv.title":
      return target.kvTitle;
    case "kv.id":
      return values.kvId;
  }
  const [kind, arg = ""] = key.split(":");
  if (kind === "queue" && (REMY_ID_QUEUES as ReadonlyArray<string>).includes(arg)) {
    return `${target.worker}-${arg}`;
  }
  if (kind === "ratelimit" && /^\d+$/.test(arg)) {
    return String(Number(arg) + target.rateLimitNamespaceOffset);
  }
  throw new Error(
    `the bundle names {{${key}}}, which this remy-id doesn't know: use the remy-id of the bundle's release`,
  );
}

/** A JSON value with every placeholder in its strings filled in (objects and arrays walked). */
export function fillValue(node: JsonValue, values: InstallValues): JsonValue {
  if (typeof node === "string") {
    return node.replaceAll(PLACEHOLDER, (_whole, key: string) => placeholderValue(key, values));
  }
  if (Array.isArray(node)) {
    return node.map((item) => fillValue(item, values));
  }
  if (typeof node === "object" && node !== null) {
    return fillObject(node, values);
  }
  return node;
}

/** An object (a binding) with every placeholder in it filled in. */
export function fillObject(node: JsonObject, values: InstallValues): JsonObject {
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fillValue(v, values)]));
}

/** The bindings the install adds to the bundle's: the target, its instance and its sender. */
export function installBindings(): Array<JsonObject> {
  return [
    { type: "plain_text", name: WORKER_TARGET_VAR, text: "{{target}}" },
    { type: "plain_text", name: WORKER_INSTANCE_VAR, text: "{{instance}}" },
    { type: "plain_text", name: EMAIL_FROM_VAR, text: "{{sender}}" },
    { type: "send_email", name: SEND_EMAIL_BINDING },
  ];
}

// ── Versions and the upgrade floor ────────────────────────────────────────────

function versionParts(v: string): { parts: Array<number>; pre: string } {
  const [core = "", pre = ""] = v.trim().replace(/^v/, "").split("-", 2);
  return { parts: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre };
}

/** Compares two release versions (x.y.z, a `-pre` sorts before its release): <0, 0, >0. */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < 3; i++) {
    const diff = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  if (x.pre === y.pre) {
    return 0;
  }
  if (!x.pre) {
    return 1;
  }
  if (!y.pre) {
    return -1;
  }
  return x.pre < y.pre ? -1 : 1;
}

/** A migration file's `-- remy-id:upgrade-from <version>`, or null. */
export function migrationUpgradeFrom(sql: string): string | null {
  for (const line of sql.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(UPGRADE_FROM_MARKER)) {
      const version = trimmed.slice(UPGRADE_FROM_MARKER.length).trim().split(/\s+/)[0] ?? "";
      if (/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version)) {
        return version;
      }
    }
  }
  return null;
}

/** The highest floor of a set of migrations (null when none is a contract step). */
export function highestFloor(migrations: ReadonlyArray<BundleMigration>): string | null {
  let floor: string | null = null;
  for (const migration of migrations) {
    if (migration.upgradeFrom && (!floor || compareVersions(migration.upgradeFrom, floor) > 0)) {
      floor = migration.upgradeFrom;
    }
  }
  return floor;
}

/** The release a database runs, as `runtime_setting` records it. */
export interface InstalledRelease {
  readonly version: string;
  readonly commit: string;
}

export type UpdatePlan =
  | { readonly ok: true; readonly pending: ReadonlyArray<BundleMigration>; readonly fresh: boolean }
  | { readonly ok: false; readonly problem: string };

/**
 * What deploying `bundle` onto a database does: the migrations still to run, in order, or why it
 * must not. `applied` is D1's `d1_migrations` names; `installed` the release recorded there (null
 * when none is: a fresh database, or one a checkout deployed before releases recorded themselves);
 * `assumeFrom` the operator's word for an unrecorded one (`--from <version>`).
 */
export function planUpdate(
  bundle: WorkerBundle,
  applied: ReadonlyArray<string>,
  installed: InstalledRelease | null,
  assumeFrom: string | null = null,
): UpdatePlan {
  const known = new Set(bundle.migrations.map((m) => m.name));
  const unknown = applied.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    return {
      ok: false,
      problem: `the database has migrations release ${bundle.version} doesn't know (${unknown.slice(0, 3).join(", ")}): a newer release runs on it. Install that release or a later one.`,
    };
  }
  if (installed && compareVersions(installed.version, bundle.version) > 0) {
    return {
      ok: false,
      problem: `release ${installed.version} runs on this database, newer than ${bundle.version}: a release never goes back. Install ${installed.version} or later.`,
    };
  }
  const done = new Set(applied);
  const pending = bundle.migrations.filter((m) => !done.has(m.name));
  const fresh = applied.length === 0;
  const floor = fresh ? null : highestFloor(pending);
  if (floor) {
    const from = installed?.version ?? assumeFrom;
    if (!from) {
      return {
        ok: false,
        problem: `release ${bundle.version} drops what releases before ${floor} still use, and the release this database runs is not recorded. Install ${floor} first, then this one; or, if it already runs ${floor} or later, say so with --from <version>.`,
      };
    }
    if (compareVersions(from, floor) < 0) {
      return {
        ok: false,
        problem: `release ${bundle.version} can't upgrade ${from} directly: it drops what releases before ${floor} still use. Install ${floor} first, then this one.`,
      };
    }
  }
  return { ok: true, pending, fresh };
}
