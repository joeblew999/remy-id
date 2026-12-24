// Staging beside production (AGENTS.md "Staging: deploy there first"; src/lib/deploy-targets.ts):
// each target's void.config.ts names its own Worker, custom domain, D1 database, KV namespace,
// rate-limit namespaces, Analytics Engine dataset and email sender; only the fnox profile picks the
// target; `bun run deploy` reaches only production and `bun run deploy:staging` only staging.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { AUTH_LIMITERS } from "../src/lib/auth-rate-limits";
import { DEPLOY_TARGETS, deployTarget } from "../src/lib/deploy-targets";
import { REMY_ID_PRIMARY_HOST } from "../src/lib/setup-spec";

const PRODUCTION = DEPLOY_TARGETS.production;
const STAGING = DEPLOY_TARGETS.staging;
/** The `cloudflare` keys that belong to one Worker: each target sets every one of them. */
const PER_WORKER_KEYS = [
  "name",
  "routes",
  "d1_databases",
  "kv_namespaces",
  "ratelimits",
  "analytics_engine_datasets",
];

const savedTarget = process.env.REMY_ID_TARGET;
afterEach(() => {
  if (savedTarget === undefined) {
    delete process.env.REMY_ID_TARGET;
  } else {
    process.env.REMY_ID_TARGET = savedTarget;
  }
  vi.resetModules();
});

/** void.config.ts as a command run with this REMY_ID_TARGET evaluates it. */
async function configFor(target: string | undefined) {
  if (target === undefined) {
    delete process.env.REMY_ID_TARGET;
  } else {
    process.env.REMY_ID_TARGET = target;
  }
  vi.resetModules();
  const mod = await import("../void.config");
  return mod.default;
}

/** `[section]` → key → the raw value text, for fnox.toml's one-line inline tables. */
function tomlSections(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current = new Map<string, string>();
  sections.set("", current);
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header?.[1]) {
      current = new Map();
      sections.set(header[1], current);
      continue;
    }
    const pair = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    if (pair?.[1] && pair[2] && !line.startsWith("#")) {
      current.set(pair[1], pair[2]);
    }
  }
  return sections;
}

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });

function packageScripts(): Map<string, string> {
  const text = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  return new Map(Object.entries(PackageSchema.parse(JSON.parse(text)).scripts));
}

describe("void.config.ts per target", () => {
  it("is today's production Worker when REMY_ID_TARGET is unset or production", async () => {
    for (const target of [undefined, "production"]) {
      const cf = (await configFor(target)).cloudflare;
      expect(cf.name).toBe("remy-id");
      expect(cf.routes).toEqual([{ pattern: REMY_ID_PRIMARY_HOST, custom_domain: true }]);
      expect(cf.d1_databases).toEqual([
        {
          binding: "DB",
          database_name: "remy-id-db",
          database_id: "856ec34a-9158-4257-95f7-02fa29c0f4ec",
          migrations_dir: "./src/db/migrations",
        },
      ]);
      expect(cf.kv_namespaces).toEqual([{ binding: "KV", id: "a44d1eece0254be699723283723b8245" }]);
      expect(cf.ratelimits).toEqual(Object.values(AUTH_LIMITERS));
    }
  });

  it("is a Worker of staging's own when REMY_ID_TARGET is staging", async () => {
    const prod = (await configFor("production")).cloudflare;
    const cf = (await configFor("staging")).cloudflare;
    expect(cf.name).toBe(STAGING.worker);
    expect(cf.routes.map((route) => route.pattern)).toEqual([STAGING.host]);
    expect(cf.d1_databases.map((db) => db.database_name)).toEqual([STAGING.database.name]);
    // No production id: `void deploy` adopts or creates staging's own database and namespace.
    expect(cf.d1_databases.map((db) => db.database_id)).not.toContain(PRODUCTION.database.id);
    expect(cf.kv_namespaces.map((kv) => kv.id)).not.toContain(PRODUCTION.kvId);
    // The same limiters, counting in namespaces of their own.
    expect(cf.ratelimits.map((limit) => limit.name)).toEqual(
      prod.ratelimits.map((limit) => limit.name),
    );
    const prodIds = new Set(prod.ratelimits.map((limit) => limit.namespace_id));
    expect(cf.ratelimits.filter((limit) => prodIds.has(limit.namespace_id))).toEqual([]);
    // The same dataset bindings, written to datasets of their own.
    expect(cf.analytics_engine_datasets.map((ds) => ds.binding)).toEqual(
      prod.analytics_engine_datasets.map((ds) => ds.binding),
    );
    const prodDatasets = new Set(prod.analytics_engine_datasets.map((ds) => ds.dataset));
    expect(cf.analytics_engine_datasets.filter((ds) => prodDatasets.has(ds.dataset))).toEqual([]);
  });

  it("sets every per-Worker key on both, so void.lock.json can't fill one in", async () => {
    for (const target of ["production", "staging"]) {
      const keys = Object.keys((await configFor(target)).cloudflare);
      expect(keys, target).toEqual(expect.arrayContaining(PER_WORKER_KEYS));
    }
  });

  it("sends each target's mail from its own sender, staging's from staging's own host", async () => {
    expect((await configFor("production")).email.from).toBe(PRODUCTION.sender);
    expect((await configFor("staging")).email.from).toBe(STAGING.sender);
    expect(STAGING.sender).toBe(`remy-id <remy-id@${STAGING.host}>`);
    expect(PRODUCTION.sender).not.toBe(STAGING.sender);
  });

  it("stops on an unknown target", () => {
    expect(() => deployTarget("prod")).toThrow(/REMY_ID_TARGET/);
    expect(deployTarget(undefined)).toBe(PRODUCTION);
    expect(deployTarget("staging")).toBe(STAGING);
  });

  it("keeps the two apart by name, and production where setup-spec says it is", () => {
    expect(PRODUCTION.host).toBe(REMY_ID_PRIMARY_HOST);
    for (const value of [STAGING.worker, STAGING.host, STAGING.database.name]) {
      expect(value).toContain("staging");
    }
    for (const value of [PRODUCTION.worker, PRODUCTION.host, PRODUCTION.database.name]) {
      expect(value).not.toContain("staging");
    }
  });
});

describe("fnox.toml", () => {
  const toml = tomlSections(readFileSync(new URL("../fnox.toml", import.meta.url), "utf8"));

  it("sets the target with the profile: production by default, staging under -P staging", () => {
    expect(toml.get("secrets")?.get("REMY_ID_TARGET")).toBe('{ default = "production" }');
    expect(toml.get("profiles.staging.secrets")?.get("REMY_ID_TARGET")).toBe(
      '{ default = "staging" }',
    );
  });

  it("reads staging's project secrets from staging's own folder", () => {
    expect(toml.get("providers.project")?.get("folder")).toBe('"Projects/remy-id"');
    expect(toml.get("profiles.staging.providers.project")?.get("folder")).toBe(
      '"Projects/remy-id-staging"',
    );
    // Staging adds no secret of its own from another provider (a production folder).
    for (const [key, value] of toml.get("profiles.staging.secrets") ?? []) {
      expect(value, key).toMatch(/^\{ default = "[^"]*" \}$/);
    }
  });
});

describe("package.json", () => {
  const scripts = packageScripts();

  it("deploys production with the default profile and staging with the staging one", () => {
    expect(scripts.get("deploy")).toBe(
      "bun run check && fnox -P default exec -- void deploy --platform cloudflare --require-email && bun run smoke",
    );
    expect(scripts.get("deploy:staging")).toBe(
      "bun run check && fnox -P staging exec -- void deploy --platform cloudflare --require-email && bun run smoke:staging",
    );
    expect(scripts.get("smoke:staging")).toBe(
      `REMY_ID_URL=https://${STAGING.host} bun cli/check-live.ts`,
    );
  });

  it("switches target only through the fnox profile", () => {
    for (const [name, command] of scripts) {
      expect(command, name).not.toMatch(/REMY_ID_TARGET=/);
      if (command.includes("-P staging")) {
        expect(name, command).toMatch(/(^staging|:staging$)/);
      }
    }
  });
});
