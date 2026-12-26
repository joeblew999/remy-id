// Release bundle and backup unit rules (cli/bundle.ts, cli/backup.ts, cli/cloudflare-api.ts):
// sha256 check, placeholder substitution, upgrade floor planning, and backup naming.
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { backupFileName } from "../cli/backup";
import { cloudflareAssetHash } from "../cli/cloudflare/build-bundle";
import {
  BUNDLE_FORMAT,
  fillObject,
  fillValue,
  installBindings,
  instanceFileForm,
  planUpdate,
  readBundle,
  sha256Hex,
} from "../cli/cloudflare/bundle";
import type { BundleMigration, WorkerBundle } from "../cli/cloudflare/bundle";
import { CF_API, cfApiBase, str } from "../cli/cloudflare/cloudflare-api";
import { parseInstance } from "../src/lib/setup/instance";
import { ACME, ACME_STAGING, ODD_LIVE } from "./_instance";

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
  "CREATE TABLE `runtime_setting` (`key` text PRIMARY KEY NOT NULL, `value` text NOT NULL, `updatedAt` integer NOT NULL, `updatedBy` text);",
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
      ],
      observability: { enabled: true },
      assetsConfig: { not_found_handling: "none" },
    },
    triggers: {
      crons: ["17 3 * * *"],
      workersDev: false,
      previewUrls: false,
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
    expect(by.REMY_ID_TARGET).toMatchObject({ type: "plain_text", text: ACME_STAGING.name });
    expect(by.__VOID_EMAIL_FROM).toMatchObject({ text: ACME_STAGING.sender });
    expect(by.SEND_EMAIL).toEqual({ type: "send_email", name: "SEND_EMAIL" });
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

describe("backup naming and API base", () => {
  it("formats UTC backup filenames from the database name", () => {
    const now = new Date("2026-12-24T10:15:00.123Z");
    expect(backupFileName(ODD_LIVE, now)).toBe(`${ODD_LIVE.database.name}-20261224T101500Z.sql`);
  });

  it("uses Cloudflare's API by default", () => {
    expect(cfApiBase({})).toBe(CF_API);
    expect(cfApiBase({ REMY_ID_CLOUDFLARE_API: "http://127.0.0.1:8788/client/v4/" })).toBe(
      "http://127.0.0.1:8788/client/v4",
    );
  });
});
