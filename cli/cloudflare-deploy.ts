// What Void does for a checkout, done straight through Cloudflare's API for a release bundle
// (cli/bundle.ts): the remy-id binary outside a checkout has no Void, no build and no Bun to run
// them with. Each function is one of Void's steps, call for call with what `void deploy`, `void
// secret`, `void db execute`, `void domain delete` and `void email setup` send (node_modules/void/
// dist/cloudflare-executor-*.mjs, email-cloudflare-*.mjs), so a Worker deployed either way is the
// same Worker:
//
//   D1 migrations     d1_migrations created and read, each pending file run with its row, as Void
//                     and wrangler record them (so a checkout's `void deploy` sees the same state)
//   queues            created by name (`<worker>-<queue>`), consumers set after the Worker
//   assets            the upload session, its buckets (base64, with the session's JWT), the
//                     completion token
//   the Worker        one multipart script upload: modules, bindings, compatibility settings,
//                     observability, the assets and their routing; existing secrets kept
//   triggers          workers.dev and previews, the custom domain, the crons
//   secrets           the Worker's secret names, put and delete
//   D1 queries        `POST …/d1/database/{id}/query`, with bound values
//   email sending     the zone's sending subdomain: ready, or onboarded
//   backups           a D1 export, polled until Cloudflare's signed URL is ready, then downloaded
//
// Every function takes the API (cli/cloudflare-api.ts): tests/cloudflare-deploy.test.ts runs each
// against the fake Cloudflare (cli/fake-cloudflare.ts).
import { z } from "zod";
import { arr, listAll, str } from "./cloudflare-api";
import type { CfApi, CfResult } from "./cloudflare-api";
import type {
  BundleConsumer,
  BundleMigration,
  InstalledRelease,
  JsonObject,
  WorkerBundle,
} from "./bundle";
import { INSTALLED_RELEASE_KEY, fromBase64 } from "./bundle";
import type { D1DatabaseLike, D1PreparedResult, D1Row } from "./d1";

/** Cloudflare's API date for the workers.dev endpoint, as Void sends it. */
const SUBDOMAIN_API_DATE = "2025-08-01";
/** Uploads take longer than an ordinary call. */
const UPLOAD_TIMEOUT_MS = 300_000;

export class CloudflareStepError extends Error {}

const enc = encodeURIComponent;
const accountPath = (api: CfApi, suffix: string) => `/accounts/${enc(api.account)}${suffix}`;
export const scriptPath = (api: CfApi, worker: string) =>
  accountPath(api, `/workers/scripts/${enc(worker)}`);

/** A call that must succeed, or an error naming the step. */
function must(res: CfResult, what: string): CfResult {
  if (!res.ok) {
    throw new CloudflareStepError(
      `${what}: Cloudflare answered HTTP ${res.status}${res.errors ? ` (${res.errors})` : ""}`,
    );
  }
  return res;
}

/** A result that should be a list, as one (empty when it isn't). */
function list(value: unknown): Array<unknown> {
  return z.array(z.unknown()).safeParse(value).data ?? [];
}

// ── D1 ────────────────────────────────────────────────────────────────────────

/** One statement's rows, as D1's query endpoint answers. */
export interface D1StatementResult {
  readonly results: Array<D1Row>;
  readonly success: boolean;
}

/**
 * Runs `sql` on the database (several statements when `params` is empty, as `void db execute`
 * does), returning each statement's result. Throws when D1 refuses it or a statement fails.
 */
export async function d1Query(
  api: CfApi,
  databaseId: string,
  sql: string,
  params: ReadonlyArray<unknown> = [],
): Promise<Array<D1StatementResult>> {
  const result = must(
    await api.request("POST", accountPath(api, `/d1/database/${enc(databaseId)}/query`), {
      body: params.length > 0 ? { sql, params } : { sql },
      timeoutMs: UPLOAD_TIMEOUT_MS,
    }),
    "D1 query",
  ).result;
  const read = list(result).map((s) => ({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D1's rows, read by name by the caller
    results: arr(s, "results") as Array<D1Row>,
    success: typeof s === "object" && s !== null && "success" in s ? s.success !== false : true,
  }));
  if (read.some((s) => !s.success)) {
    throw new CloudflareStepError("D1 query: a statement failed");
  }
  return read;
}

/**
 * D1 through the API, in the shape the CLI's raw SQL uses (cli/d1.ts), with bound values. The id,
 * or how to find it on the first query.
 */
export function apiD1(api: CfApi, databaseId: string | (() => Promise<string>)): D1DatabaseLike {
  let id: Promise<string> | null = null;
  async function exec<T>(query: string, values: ReadonlyArray<unknown>) {
    id ??= typeof databaseId === "string" ? Promise.resolve(databaseId) : databaseId();
    const [first] = await d1Query(api, await id, query, values);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D1 rows; the caller names their type, as with the real binding
    const result: D1PreparedResult<T> = { results: (first?.results ?? []) as Array<T> };
    return result;
  }
  return {
    prepare(query: string) {
      const bound = (values: ReadonlyArray<unknown>) => ({
        first: async <T>() => (await exec<T>(query, values)).results?.[0] ?? null,
        all: <T>() => exec<T>(query, values),
        run: () => exec(query, values),
      });
      return {
        bind: (...values: Array<unknown>) => bound(values),
        all: <T>() => exec<T>(query, []),
      };
    },
  };
}

/** Void's (and wrangler's) migrations table, created the way they create it. */
const MIGRATIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS "d1_migrations"(
\t\tid         INTEGER PRIMARY KEY AUTOINCREMENT,
\t\tname       TEXT UNIQUE,
\t\tapplied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`;

/** The migrations D1 has run, in order (making the table first, as Void does). */
export async function appliedMigrations(api: CfApi, databaseId: string): Promise<Array<string>> {
  await d1Query(api, databaseId, MIGRATIONS_TABLE_SQL);
  const [rows] = await d1Query(api, databaseId, `SELECT * FROM "d1_migrations" ORDER BY id`);
  return (rows?.results ?? []).flatMap((row) => (typeof row.name === "string" ? [row.name] : []));
}

/**
 * Runs each pending migration with its d1_migrations row in one query, in order, as Void does: a
 * failure stops there, with the earlier ones recorded. Returns the names it ran.
 */
export async function applyMigrations(
  api: CfApi,
  databaseId: string,
  pending: ReadonlyArray<BundleMigration>,
  say: (line: string) => void = () => {},
): Promise<Array<string>> {
  const ran: Array<string> = [];
  for (const migration of pending) {
    const sql = `${migration.sql.replaceAll("\r\n", "\n")}\nINSERT INTO "d1_migrations" (name)\nvalues ('${migration.name.replaceAll("'", "''")}');`;
    try {
      await d1Query(api, databaseId, sql);
    } catch (error) {
      throw new CloudflareStepError(
        `migration ${migration.name} failed (${error instanceof Error ? error.message : String(error)}); ${ran.length} ran before it and stay recorded`,
      );
    }
    ran.push(migration.name);
    say(`ok   migration ${migration.name}`);
  }
  return ran;
}

/** D1 read replicas on, as void.config.ts `database.readReplication` asks Void for. */
export async function enableReadReplication(api: CfApi, databaseId: string): Promise<void> {
  must(
    await api.request("PUT", accountPath(api, `/d1/database/${enc(databaseId)}`), {
      body: { read_replication: { mode: "auto" } },
    }),
    "D1 read replication",
  );
}

/** The release the database records (null for a fresh one, or one deployed before it recorded). */
export async function readInstalledRelease(
  api: CfApi,
  databaseId: string,
): Promise<InstalledRelease | null> {
  const [tables] = await d1Query(
    api,
    databaseId,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_setting'",
  );
  if ((tables?.results ?? []).length === 0) {
    return null;
  }
  const [rows] = await d1Query(api, databaseId, "SELECT value FROM runtime_setting WHERE key = ?", [
    INSTALLED_RELEASE_KEY,
  ]);
  const value = rows?.results[0]?.value;
  if (typeof value !== "string") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    const version = str(parsed, "version");
    return version ? { version, commit: str(parsed, "commit") } : null;
  } catch {
    return null;
  }
}

/** Records the release the database now runs (`runtime_setting`; no migration needed). */
export async function recordInstalledRelease(
  api: CfApi,
  databaseId: string,
  release: InstalledRelease,
  by: string,
  now = Date.now(),
): Promise<void> {
  await d1Query(
    api,
    databaseId,
    "INSERT INTO runtime_setting (key, value, updatedAt, updatedBy) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt, updatedBy = excluded.updatedBy",
    [INSTALLED_RELEASE_KEY, JSON.stringify(release), now, by],
  );
}

// ── Queues ────────────────────────────────────────────────────────────────────

/** Each of `names` as a queue on the account, made when missing. Returns name → queue id. */
export async function ensureQueues(
  api: CfApi,
  names: ReadonlyArray<string>,
  say: (line: string) => void = () => {},
): Promise<Map<string, string>> {
  const listed = await listAll(api, accountPath(api, "/queues"));
  if ("error" in listed) {
    throw new CloudflareStepError(`listing the queues: ${listed.error}`);
  }
  const ids = new Map<string, string>();
  for (const queue of listed.items) {
    ids.set(str(queue, "queue_name"), str(queue, "queue_id"));
  }
  for (const name of names) {
    if (ids.has(name)) {
      continue;
    }
    const made = must(
      await api.request("POST", accountPath(api, "/queues"), { body: { queue_name: name } }),
      `creating the queue ${name}`,
    ).result;
    ids.set(name, str(made, "queue_id"));
    say(`ok   created the queue ${name}`);
  }
  return ids;
}

/**
 * The Worker as each queue's consumer, with the bundle's settings (after the Worker exists):
 * updated when it already consumes it, added otherwise, as Void's deploy does.
 */
export async function publishConsumers(
  api: CfApi,
  worker: string,
  consumers: ReadonlyArray<BundleConsumer & { readonly queueName: string }>,
): Promise<void> {
  for (const consumer of consumers) {
    const found = must(
      await api.request("GET", accountPath(api, "/queues"), {
        query: { page: 1, name: consumer.queueName },
      }),
      `reading the queue ${consumer.queueName}`,
    ).result;
    const queue = list(found).find((q) => str(q, "queue_name") === consumer.queueName);
    if (!queue) {
      throw new CloudflareStepError(`the queue ${consumer.queueName} does not exist`);
    }
    const body = { type: "worker", script_name: worker, settings: consumer.settings };
    const existing = arr(queue, "consumers").find(
      (c) => (str(c, "script") || str(c, "script_name") || str(c, "service")) === worker,
    );
    const queuePath = accountPath(api, `/queues/${enc(str(queue, "queue_id"))}/consumers`);
    must(
      existing
        ? await api.request("PUT", `${queuePath}/${enc(str(existing, "consumer_id"))}`, { body })
        : await api.request("POST", queuePath, { body }),
      `the Worker as the consumer of ${consumer.queueName}`,
    );
  }
}

// ── Assets and the Worker ─────────────────────────────────────────────────────

/**
 * Uploads the bundle's static assets for the Worker and returns the completion token its script
 * upload attaches. Cloudflare asks only for the files it doesn't hold yet: none on an unchanged
 * release, when the session's own token completes it.
 */
export async function uploadAssets(
  api: CfApi,
  worker: string,
  assets: WorkerBundle["assets"],
): Promise<string> {
  const manifest = Object.fromEntries(assets.map((a) => [a.path, { hash: a.hash, size: a.size }]));
  const session = must(
    await api.request("POST", `${scriptPath(api, worker)}/assets-upload-session`, {
      body: { manifest },
    }),
    "starting the assets upload",
  ).result;
  const sessionJwt = str(session, "jwt");
  if (!sessionJwt) {
    throw new CloudflareStepError("starting the assets upload: Cloudflare sent no token");
  }
  const buckets = arr(session, "buckets").map((bucket) =>
    Array.isArray(bucket) ? bucket.filter((h): h is string => typeof h === "string") : [],
  );
  if (buckets.every((bucket) => bucket.length === 0)) {
    return sessionJwt;
  }
  const byHash = new Map(assets.map((a) => [a.hash, a]));
  let completion = "";
  for (const bucket of buckets) {
    const form = new FormData();
    for (const hash of bucket) {
      const asset = byHash.get(hash);
      if (!asset) {
        throw new CloudflareStepError(`Cloudflare asked for an asset the bundle hasn't (${hash})`);
      }
      form.append(hash, new File([asset.content], hash, { type: asset.contentType }));
    }
    const res = await api.request("POST", accountPath(api, "/workers/assets/upload"), {
      query: { base64: "true" },
      form,
      bearer: sessionJwt,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
    const result = must(res, "uploading assets").result;
    completion = str(result, "jwt") || completion;
  }
  if (!completion) {
    throw new CloudflareStepError("uploading assets: Cloudflare sent no completion token");
  }
  return completion;
}

/** The script upload's metadata (cli/bundle.ts fills the bindings' placeholders first). */
export interface ScriptMetadata {
  readonly main_module: string;
  readonly compatibility_date: string;
  readonly compatibility_flags: ReadonlyArray<string>;
  readonly bindings: ReadonlyArray<JsonObject>;
  /** Secrets already on the Worker stay (a new one's first come in `bindings`). */
  readonly keep_bindings: ReadonlyArray<string>;
  readonly assets: { readonly jwt: string; readonly config: JsonObject };
  readonly observability?: JsonObject;
}

/** Uploads and deploys the Worker: its modules and metadata in one multipart request. */
export async function uploadWorker(
  api: CfApi,
  worker: string,
  metadata: ScriptMetadata,
  modules: WorkerBundle["modules"],
): Promise<void> {
  const form = new FormData();
  form.append(
    "metadata",
    new File([JSON.stringify(metadata)], "metadata.json", { type: "application/json" }),
  );
  for (const module of modules) {
    form.append(
      module.name,
      new File([fromBase64(module.content)], module.name, { type: module.contentType }),
    );
  }
  must(
    await api.request("PUT", scriptPath(api, worker), { form, timeoutMs: UPLOAD_TIMEOUT_MS }),
    `uploading the Worker ${worker}`,
  );
}

/** workers.dev and preview URLs, the custom domain and the crons, as Void's deploy sets them. */
export async function publishTriggers(
  api: CfApi,
  worker: string,
  triggers: {
    readonly workersDev: boolean;
    readonly previewUrls: boolean;
    readonly crons: ReadonlyArray<string>;
    readonly domain: { readonly host: string; readonly zone: string } | null;
  },
): Promise<void> {
  const script = scriptPath(api, worker);
  must(
    await api.request("POST", `${script}/subdomain`, {
      body: { enabled: triggers.workersDev, previews_enabled: triggers.previewUrls },
      headers: { "Cloudflare-Workers-Script-Api-Date": SUBDOMAIN_API_DATE },
    }),
    "workers.dev",
  );
  if (triggers.domain) {
    must(
      await api.request("PUT", `${script}/domains/records`, {
        body: {
          override_scope: true,
          override_existing_origin: true,
          override_existing_dns_record: true,
          origins: [{ hostname: triggers.domain.host, zone_name: triggers.domain.zone }],
        },
      }),
      `the custom domain ${triggers.domain.host}`,
    );
  }
  must(
    await api.request("PUT", `${script}/schedules`, {
      body: triggers.crons.map((cron) => ({ cron })),
    }),
    "the crons",
  );
}

// ── Secrets and the custom domain ─────────────────────────────────────────────

/** The Worker's secret names, or why they can't be read. */
export async function listWorkerSecrets(
  api: CfApi,
  worker: string,
): Promise<{ names: Array<string> } | { error: string }> {
  const res = await api.request("GET", `${scriptPath(api, worker)}/secrets`);
  if (!res.ok || !Array.isArray(res.result)) {
    return { error: `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}` };
  }
  return {
    names: list(res.result)
      .map((row) => str(row, "name"))
      .filter(Boolean),
  };
}

/** Puts one secret on the Worker (`void secret put`). */
export async function putWorkerSecret(
  api: CfApi,
  worker: string,
  name: string,
  value: string,
): Promise<void> {
  must(
    await api.request("PUT", `${scriptPath(api, worker)}/secrets`, {
      body: { name, text: value, type: "secret_text" },
    }),
    `putting ${name} on the Worker`,
  );
}

/** Deletes one secret from the Worker (`void secret delete`); false when it wasn't there. */
export async function deleteWorkerSecret(
  api: CfApi,
  worker: string,
  name: string,
): Promise<boolean> {
  const res = await api.request("DELETE", `${scriptPath(api, worker)}/secrets/${enc(name)}`);
  if (res.status === 404) {
    return false;
  }
  must(res, `deleting ${name} from the Worker`);
  return true;
}

/** Detaches a custom domain by its id (`void domain delete`). */
export async function deleteWorkerDomain(api: CfApi, domainId: string): Promise<void> {
  must(
    await api.request("DELETE", accountPath(api, `/workers/domains/${enc(domainId)}`)),
    "detaching the custom domain",
  );
}

// ── Email sending ─────────────────────────────────────────────────────────────

export type EmailSendingState =
  | { readonly kind: "ready"; readonly zoneId: string }
  | { readonly kind: "pending"; readonly zoneId: string }
  | { readonly kind: "absent"; readonly zoneId: string }
  | { readonly kind: "unknown"; readonly reason: string };

/** The host's state in the zone's Email Sending: enabled (ready), onboarded but not yet, or absent. */
export async function emailSendingState(
  api: CfApi,
  zone: string,
  host: string,
): Promise<EmailSendingState> {
  const zones = await api.request("GET", "/zones", { query: { name: zone } });
  const zoneId = str(list(zones.result)[0], "id");
  if (!zones.ok || !zoneId) {
    return {
      kind: "unknown",
      reason: `the zone ${zone} is not on this Cloudflare account (HTTP ${zones.status})`,
    };
  }
  const res = await api.request("GET", `/zones/${enc(zoneId)}/email/sending/subdomains`);
  if (!res.ok || !Array.isArray(res.result)) {
    return {
      kind: "unknown",
      reason: `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}${res.status === 403 ? " (the token needs Email Sending: Edit)" : ""}`,
    };
  }
  const row = list(res.result).find((s) => str(s, "name") === host);
  if (!row) {
    return { kind: "absent", zoneId };
  }
  const enabled = z.object({ enabled: z.boolean() }).safeParse(row).data?.enabled === true;
  return { kind: enabled ? "ready" : "pending", zoneId };
}

/**
 * Onboards the host for Email Sending, as `void email setup` does on a sending-only domain:
 * Cloudflare adds its SPF, DKIM, DMARC and bounce records under the host. Already onboarded
 * (Cloudflare's code 2040) is fine.
 */
export async function onboardEmailSending(api: CfApi, zoneId: string, host: string): Promise<void> {
  const res = await api.request("POST", `/zones/${enc(zoneId)}/email/sending/subdomains`, {
    body: { name: host },
  });
  if (!res.ok && !/\b2040\b|already/i.test(res.errors)) {
    must(res, `onboarding ${host} for Email Sending`);
  }
}

// ── Backups ───────────────────────────────────────────────────────────────────

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The database as SQL (D1's export: started, polled until Cloudflare's signed URL is ready, then
 * downloaded). D1 holds other queries while it exports.
 */
export async function exportD1(
  api: CfApi,
  databaseId: string,
  options: { fetchImpl?: FetchLike; pollMs?: number; attempts?: number } = {},
): Promise<{ sql: string; filename: string }> {
  const path = accountPath(api, `/d1/database/${enc(databaseId)}/export`);
  let bookmark = "";
  for (let attempt = 0; attempt < (options.attempts ?? 120); attempt++) {
    const result = must(
      await api.request("POST", path, {
        body: bookmark
          ? { output_format: "polling", current_bookmark: bookmark }
          : { output_format: "polling" },
      }),
      "exporting D1",
    ).result;
    bookmark = str(result, "at_bookmark") || bookmark;
    const status = str(result, "status");
    if (status === "error") {
      throw new CloudflareStepError(`exporting D1: ${str(result, "error") || "it failed"}`);
    }
    // The signed URL sits under `result` (wrangler reads it there) or at the top.
    const inner =
      typeof result === "object" && result !== null && "result" in result ? result.result : result;
    const url = str(inner, "signed_url") || str(result, "signed_url");
    if (status === "complete" && url) {
      const res = await (options.fetchImpl ?? fetch)(url);
      if (!res.ok) {
        throw new CloudflareStepError(`downloading the D1 export: HTTP ${res.status}`);
      }
      return { sql: await res.text(), filename: str(inner, "filename") || `${databaseId}.sql` };
    }
    await new Promise((resolve) => {
      setTimeout(resolve, options.pollMs ?? 1000);
    });
  }
  throw new CloudflareStepError("exporting D1: Cloudflare didn't finish in time; try again");
}
