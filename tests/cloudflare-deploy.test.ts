// Self-host from a release (plans/product.md stage 5): every Cloudflare API call the remy-id binary
// makes in place of the Void CLI (cli/cloudflare-deploy.ts), each against the fake Cloudflare
// (cli/fake-cloudflare.ts, real SQL on node:sqlite), plus the bundle's rules (cli/bundle.ts): the
// sha256 check, the placeholders, and the update plan that never goes back and never skips a
// contract step's floor. No call leaves the process.
import { mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { backupDatabase, backupFileName } from "../cli/backup";
import { cloudflareAssetHash } from "../cli/build-bundle";
import {
  BUNDLE_FORMAT,
  fillObject,
  fillValue,
  installBindings,
  instanceFileForm,
  planUpdate,
  readBundle,
  sha256Hex,
} from "../cli/bundle";
import type { BundleMigration, JsonObject, WorkerBundle } from "../cli/bundle";
import { CF_API, cfApiBase, cloudflareApi, str } from "../cli/cloudflare-api";
import type { CfApi } from "../cli/cloudflare-api";
import {
  appliedMigrations,
  applyMigrations,
  d1Query,
  deleteWorkerSecret,
  emailSendingState,
  enableReadReplication,
  ensureQueues,
  exportD1,
  listWorkerSecrets,
  onboardEmailSending,
  publishConsumers,
  publishTriggers,
  putWorkerSecret,
  readInstalledRelease,
  recordInstalledRelease,
  uploadAssets,
  uploadWorker,
} from "../cli/cloudflare-deploy";
import { fakeCloudflare, fakeCloudflareWorld, stateOf } from "../cli/fake-cloudflare";
import type { FakeCloudflareWorld } from "../cli/fake-cloudflare";
import { parseInstance } from "../src/lib/instance";
import { ACME, ACME_STAGING, ODD_LIVE } from "./_instance";

const ENV = { CLOUDFLARE_API_TOKEN: "fake-token", CLOUDFLARE_ACCOUNT_ID: "fake-account" };

function fake(): {
  world: FakeCloudflareWorld;
  api: CfApi;
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
} {
  const world = fakeCloudflareWorld();
  const handler = fakeCloudflare(world);
  const fetchImpl = async (input: string, init?: RequestInit) => handler(new Request(input, init));
  const api = cloudflareApi(ENV, fetchImpl);
  if (!api) {
    throw new Error("no API");
  }
  return { world, api, fetchImpl };
}

const calls = (world: FakeCloudflareWorld) =>
  world.calls.map((call) => `${call.method} ${call.path.replace("/accounts/fake-account", "")}`);

async function newDatabase(api: CfApi, name = "acme-id-staging-db"): Promise<string> {
  const res = await api.request("POST", `/accounts/${api.account}/d1/database`, { body: { name } });
  return str(res.result, "uuid");
}

const migration = (
  name: string,
  sql: string,
  upgradeFrom: string | null = null,
): BundleMigration => ({
  name,
  sql,
  upgradeFrom,
});

const M1 = migration(
  "20270101000000_first.sql",
  "CREATE TABLE `runtime_setting` (`key` text PRIMARY KEY NOT NULL, `value` text NOT NULL, `updatedAt` integer NOT NULL, `updatedBy` text);\n--> statement-breakpoint\nCREATE TABLE `note` (`id` integer PRIMARY KEY, `body` text);",
);
const M2 = migration("20270201000000_second.sql", "ALTER TABLE `note` ADD `author` text;");
const M3 = migration(
  "20270301000000_contract.sql",
  "-- remy-id:upgrade-from 0.3.0\nALTER TABLE `note` DROP COLUMN `author`;",
  "0.3.0",
);

function asset(path: string, text: string) {
  const bytes = new TextEncoder().encode(text);
  return {
    path,
    hash: cloudflareAssetHash(bytes, path.slice(path.lastIndexOf("."))),
    size: bytes.byteLength,
    contentType: "text/plain; charset=utf-8",
    content: btoa(text),
  };
}

function sampleBundle(overrides: Partial<WorkerBundle> = {}): WorkerBundle {
  return {
    format: BUNDLE_FORMAT,
    version: "0.2.0",
    commit: "abc123",
    upgradeFrom: null,
    script: {
      mainModule: "index.js",
      compatibilityDate: "2026-03-24",
      compatibilityFlags: ["nodejs_compat"],
      bindings: [
        { type: "d1", name: "DB", id: "{{d1.id}}" },
        { type: "kv_namespace", name: "KV", namespace_id: "{{kv.id}}" },
        { type: "queue", name: "QUEUE_NOTICES", queue_name: "{{queue:notices}}" },
        {
          type: "ratelimit",
          name: "AUTH_IP_LIMITER",
          namespace_id: "{{ratelimit:1001}}",
          simple: { limit: 1, period: 60 },
        },
        { type: "analytics_engine", name: "AUTH_EVENTS", dataset: "{{dataset}}" },
      ],
      observability: { enabled: true },
      assetsConfig: { not_found_handling: "none" },
    },
    triggers: {
      crons: ["17 3 * * *"],
      workersDev: true,
      previewUrls: true,
      customDomain: true,
      consumers: [{ queue: "notices", settings: { batch_size: 10, max_retries: 15 } }],
    },
    modules: [
      {
        name: "index.js",
        contentType: "application/javascript+module",
        content: btoa("export default { fetch() { return new Response('ok') } }"),
      },
    ],
    assets: [asset("/favicon.svg", "<svg/>"), asset("/llms.txt", "Remy ID")],
    migrations: [M1, M2],
    ...overrides,
  };
}

const temps: Array<string> = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("the release bundle (cli/bundle.ts)", () => {
  it("is read only when its sha256 matches the release's, and only in a format this remy-id reads", () => {
    const bytes = new Uint8Array(gzipSync(JSON.stringify(sampleBundle())));
    expect(readBundle(bytes, sha256Hex(bytes)).version).toBe("0.2.0");
    expect(() => readBundle(bytes, "0".repeat(64))).toThrow(/damaged or not the release's/);
    const later = new Uint8Array(gzipSync(JSON.stringify({ ...sampleBundle(), format: 99 })));
    expect(() => readBundle(later, sha256Hex(later))).toThrow(/reads format 1/);
  });

  it("fills its placeholders from the operator's instance and target, and adds the install's own bindings", () => {
    const values = { instance: ACME, target: ACME_STAGING, databaseId: "d1-x", kvId: "kv-y" };
    const bindings = [...sampleBundle().script.bindings, ...installBindings()].map((b) =>
      fillObject(b, values),
    );
    const by = Object.fromEntries(bindings.map((b) => [b.name, b]));
    expect(by.DB).toEqual({ type: "d1", name: "DB", id: "d1-x" });
    expect(by.KV).toMatchObject({ namespace_id: "kv-y" });
    expect(by.QUEUE_NOTICES).toMatchObject({ queue_name: `${ACME_STAGING.worker}-notices` });
    expect(by.AUTH_IP_LIMITER).toMatchObject({
      namespace_id: String(1001 + ACME_STAGING.rateLimitNamespaceOffset),
    });
    expect(by.AUTH_EVENTS).toMatchObject({ dataset: ACME_STAGING.dataset });
    expect(by.REMY_ID_TARGET).toMatchObject({ type: "plain_text", text: ACME_STAGING.name });
    expect(by.__VOID_EMAIL_FROM).toMatchObject({ text: ACME_STAGING.sender });
    expect(by.SEND_EMAIL).toEqual({ type: "send_email", name: "SEND_EMAIL" });
    // The Worker's instance var reads back as the same instance.
    const instanceVar = str(by.REMY_ID_INSTANCE_JSON, "text");
    expect(parseInstance(JSON.parse(instanceVar), "the var")).toEqual(ACME);
    expect(instanceFileForm(ACME)).toMatchObject({ service: ACME.service, domain: ACME.domain });
    expect(() => fillValue({ x: "{{r2.id}}" }, values)).toThrow(/doesn't know/);
  });
});

describe("the update plan (cli/bundle.ts planUpdate)", () => {
  const bundle = sampleBundle({ version: "0.4.0", migrations: [M1, M2, M3], upgradeFrom: "0.3.0" });

  it("runs every migration on a new database, and only the pending ones on an update", () => {
    expect(planUpdate(bundle, [], null)).toEqual({ ok: true, pending: [M1, M2, M3], fresh: true });
    expect(planUpdate(bundle, [M1.name, M2.name], { version: "0.3.1", commit: "" })).toEqual({
      ok: true,
      pending: [M3],
      fresh: false,
    });
    expect(
      planUpdate(bundle, [M1.name, M2.name, M3.name], { version: "0.4.0", commit: "" }),
    ).toEqual({ ok: true, pending: [], fresh: false });
  });

  it("never goes back to an older release", () => {
    const old = sampleBundle({ version: "0.2.0", migrations: [M1] });
    const newer = planUpdate(old, [M1.name, M2.name], null);
    expect(newer.ok).toBe(false);
    expect(!newer.ok && newer.problem).toMatch(/doesn't know \(20270201000000_second.sql\)/);
    const recorded = planUpdate(old, [M1.name], { version: "0.3.0", commit: "" });
    expect(!recorded.ok && recorded.problem).toMatch(/a release never goes back/);
  });

  it("refuses to skip past a contract step's floor, naming the release to install first", () => {
    const skip = planUpdate(bundle, [M1.name], { version: "0.2.0", commit: "" });
    expect(!skip.ok && skip.problem).toMatch(/can't upgrade 0.2.0 directly.*Install 0.3.0 first/);
    const unrecorded = planUpdate(bundle, [M1.name, M2.name], null);
    expect(!unrecorded.ok && unrecorded.problem).toMatch(/Install 0.3.0 first.*--from <version>/);
    expect(planUpdate(bundle, [M1.name, M2.name], null, "0.3.0")).toMatchObject({
      ok: true,
      pending: [M3],
    });
  });
});

describe("D1 through the API, as Void does it", () => {
  it("records migrations in d1_migrations like Void, runs only pending ones, and stops at a failure", async () => {
    const { api } = fake();
    const id = await newDatabase(api);
    expect(await appliedMigrations(api, id)).toEqual([]);
    expect(await applyMigrations(api, id, [M1, M2])).toEqual([M1.name, M2.name]);
    expect(await appliedMigrations(api, id)).toEqual([M1.name, M2.name]);
    const broken = migration("20270401000000_broken.sql", "ALTER TABLE `nothing` ADD `x` text;");
    await expect(applyMigrations(api, id, [M3, broken])).rejects.toThrow(
      /migration 20270401000000_broken.sql failed .*1 ran before it and stay recorded/,
    );
    expect(await appliedMigrations(api, id)).toEqual([M1.name, M2.name, M3.name]);
  });

  it("records the installed release in runtime_setting and reads it back", async () => {
    const { api } = fake();
    const id = await newDatabase(api);
    expect(await readInstalledRelease(api, id)).toBeNull(); // no table yet: a fresh database
    await appliedMigrations(api, id);
    await applyMigrations(api, id, [M1]);
    expect(await readInstalledRelease(api, id)).toBeNull();
    await recordInstalledRelease(api, id, { version: "0.2.0", commit: "abc" }, "test", 1);
    await recordInstalledRelease(api, id, { version: "0.2.1", commit: "def" }, "test", 2);
    expect(await readInstalledRelease(api, id)).toEqual({ version: "0.2.1", commit: "def" });
    const [rows] = await d1Query(api, id, "SELECT COUNT(*) AS n FROM runtime_setting");
    expect(rows?.results[0]?.n).toBe(1);
  });

  it("turns read replication on, as void.config.ts asks", async () => {
    const { api, world } = fake();
    const id = await newDatabase(api);
    await enableReadReplication(api, id);
    expect(world.d1.get(id)?.replication).toBe("auto");
  });

  it("exports the database as SQL, polled until Cloudflare's signed URL is ready", async () => {
    const { api, fetchImpl } = fake();
    const id = await newDatabase(api, ODD_LIVE.database.name);
    await appliedMigrations(api, id);
    await applyMigrations(api, id, [M1]);
    await d1Query(api, id, "INSERT INTO note (body) VALUES (?)", ["kept"]);
    const { sql } = await exportD1(api, id, { fetchImpl, pollMs: 0 });
    expect(sql).toContain("CREATE TABLE `note`");
    expect(sql).toContain(`INSERT INTO "note" VALUES(1,'kept');`);

    const dir = mkdtempSync(join(tmpdir(), "remy-id-backup-"));
    temps.push(dir);
    const now = new Date("2026-12-24T10:15:00.123Z");
    const saved = await backupDatabase(api, ODD_LIVE, dir, { now, fetchImpl, pollMs: 0 });
    expect(saved.kind).toBe("saved");
    const path = saved.kind === "saved" ? saved.path : "";
    expect(path).toBe(join(dir, `${ODD_LIVE.database.name}-20261224T101500Z.sql`));
    expect(backupFileName(ODD_LIVE, now)).toBe(`${ODD_LIVE.database.name}-20261224T101500Z.sql`);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toContain("'kept'");
  });

  it("has nothing to back up when the target has no database", async () => {
    const { api } = fake();
    const dir = mkdtempSync(join(tmpdir(), "remy-id-backup-"));
    temps.push(dir);
    expect(await backupDatabase(api, ODD_LIVE, dir)).toMatchObject({ kind: "none" });
  });
});

describe("the Worker through the API, as Void's deploy does it", () => {
  it("uploads only the assets Cloudflare doesn't hold, then completes with its token", async () => {
    const { api, world } = fake();
    const bundle = sampleBundle();
    const first = await uploadAssets(api, "acme-id-staging", bundle.assets);
    expect(first).toMatch(/^completion-/);
    expect(world.assets.size).toBe(2);
    expect(calls(world)).toEqual([
      "POST /workers/scripts/acme-id-staging/assets-upload-session",
      "POST /workers/assets/upload",
    ]);
    world.calls.length = 0;
    // The same release again: nothing to upload, the session's own token completes it.
    const again = await uploadAssets(api, "acme-id-staging", bundle.assets);
    expect(again).toMatch(/^session-/);
    expect(calls(world)).toEqual(["POST /workers/scripts/acme-id-staging/assets-upload-session"]);
  });

  it("uploads the Worker with its modules and bindings, keeping the secrets it has", async () => {
    const { api, world } = fake();
    const bundle = sampleBundle();
    const metadata = (bindings: Array<JsonObject>) => ({
      main_module: "index.js",
      compatibility_date: bundle.script.compatibilityDate,
      compatibility_flags: bundle.script.compatibilityFlags,
      bindings,
      keep_bindings: ["secret_text", "secret_key"],
      assets: { jwt: "completion-x", config: bundle.script.assetsConfig },
    });
    await uploadWorker(
      api,
      "acme-id-staging",
      metadata([{ type: "secret_text", name: "BETTER_AUTH_SECRET", text: "first" }]),
      bundle.modules,
    );
    await uploadWorker(api, "acme-id-staging", metadata([]), bundle.modules);
    const script = world.scripts.get("acme-id-staging");
    expect(script?.versions).toBe(2);
    expect(script?.modules).toEqual(["index.js"]);
    expect(script?.mainModule).toBe("index.js");
    expect(script?.secrets.get("BETTER_AUTH_SECRET")).toBe("first");
  });

  it("sets workers.dev, the custom domain and the crons", async () => {
    const { api, world } = fake();
    const bundle = sampleBundle();
    await uploadWorker(
      api,
      ACME_STAGING.worker,
      {
        main_module: "index.js",
        compatibility_date: "2026-03-24",
        compatibility_flags: [],
        bindings: [],
        keep_bindings: [],
        assets: { jwt: "j", config: {} },
      },
      bundle.modules,
    );
    await publishTriggers(api, ACME_STAGING.worker, {
      workersDev: true,
      previewUrls: false,
      crons: ["*/5 * * * *", "17 3 * * *"],
      domain: { host: ACME_STAGING.host, zone: ACME_STAGING.zone },
    });
    expect(stateOf(world).workers[ACME_STAGING.worker]).toMatchObject({
      crons: ["*/5 * * * *", "17 3 * * *"],
      workersDev: { enabled: true, previews_enabled: false },
    });
    expect(stateOf(world).domains).toEqual([`${ACME_STAGING.host} → ${ACME_STAGING.worker}`]);
  });

  it("creates missing queues and makes the Worker their consumer, updating it the second time", async () => {
    const { api, world } = fake();
    const names = ACME_STAGING.queues;
    const ids = await ensureQueues(api, names);
    expect([...ids.keys()]).toEqual([...names]);
    await ensureQueues(api, names);
    expect(world.queues).toHaveLength(names.length);
    const consumers = names.map((queueName) => ({
      queue: queueName,
      queueName,
      settings: { batch_size: 10 },
    }));
    await publishConsumers(api, ACME_STAGING.worker, consumers);
    world.calls.length = 0;
    await publishConsumers(api, ACME_STAGING.worker, [
      { queue: names[0] ?? "", queueName: names[0] ?? "", settings: { batch_size: 5 } },
    ]);
    expect(calls(world).at(-1)).toMatch(/^PUT \/queues\/[0-9a-f]{32}\/consumers\/[0-9a-f]{32}$/);
    expect(world.queues[0]?.consumers).toHaveLength(1);
    expect(world.queues[0]?.consumers[0]?.settings).toEqual({ batch_size: 5 });
  });

  it("puts, lists and deletes the Worker's secrets", async () => {
    const { api, world } = fake();
    await uploadWorker(
      api,
      "w",
      {
        main_module: "index.js",
        compatibility_date: "2026-03-24",
        compatibility_flags: [],
        bindings: [],
        keep_bindings: [],
        assets: { jwt: "j", config: {} },
      },
      sampleBundle().modules,
    );
    await putWorkerSecret(api, "w", "ADMIN_EMAILS", "a@example.com");
    expect(await listWorkerSecrets(api, "w")).toEqual({ names: ["ADMIN_EMAILS"] });
    expect(world.scripts.get("w")?.secrets.get("ADMIN_EMAILS")).toBe("a@example.com");
    expect(await deleteWorkerSecret(api, "w", "ADMIN_EMAILS")).toBe(true);
    expect(await deleteWorkerSecret(api, "w", "ADMIN_EMAILS")).toBe(false);
    expect(await listWorkerSecrets(api, "nobody")).toMatchObject({ error: /HTTP 404/ });
  });
});

describe("Email Sending through the API, as `void email setup` does it", () => {
  it("onboards the address once, and reads it as ready", async () => {
    const { api } = fake();
    const absent = await emailSendingState(api, ACME_STAGING.zone, ACME_STAGING.host);
    expect(absent).toEqual({ kind: "absent", zoneId: `zone-${ACME_STAGING.zone}` });
    const zoneId = absent.kind === "absent" ? absent.zoneId : "";
    await onboardEmailSending(api, zoneId, ACME_STAGING.host);
    await onboardEmailSending(api, zoneId, ACME_STAGING.host); // already onboarded: fine
    expect(await emailSendingState(api, ACME_STAGING.zone, ACME_STAGING.host)).toEqual({
      kind: "ready",
      zoneId,
    });
  });
});

describe("the API address", () => {
  it("is Cloudflare's unless the test-only override names another", () => {
    expect(cfApiBase({})).toBe(CF_API);
    expect(cfApiBase({ REMY_ID_CLOUDFLARE_API: "http://127.0.0.1:8788/client/v4/" })).toBe(
      "http://127.0.0.1:8788/client/v4",
    );
  });
});
