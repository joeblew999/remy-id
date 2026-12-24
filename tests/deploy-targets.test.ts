// Targets beside production (AGENTS.md "Staging: deploy there first"; src/lib/deploy-targets.ts):
// every fact about a target follows from its name by one convention, production's derived names
// are today's live ones, each target's void.config.ts names its own Worker, custom domain, D1, KV,
// rate-limit namespaces, Analytics Engine dataset and email sender with the ids its names resolve
// to, and the target runner (cli/target.ts) is the one way to pick a target: every script that
// reaches one goes through it, no staging-only script comes back, and no CLI hard-codes a target.
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { renderCloudflareIds } from "../cli/cloudflare-ids";
import {
  fnoxManagedNames,
  fnoxProjectNames,
  parseRunnerArgs,
  pickTarget,
  runnerCommand,
  runnerEnv,
} from "../cli/target-args";
import { AUTH_LIMITERS } from "../src/lib/auth-rate-limits";
import { CLOUDFLARE_IDS } from "../src/lib/cloudflare-ids";
import {
  DEPLOY_TARGETS,
  DEPLOY_TARGET_NAMES,
  REMY_ID_QUEUES,
  deployTarget,
  deployTargetForUrl,
  deriveTarget,
  targetCommand,
} from "../src/lib/deploy-targets";
import { remyIdSite } from "../src/lib/setup-spec";

function read(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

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

describe("the naming convention", () => {
  it("derives production's every name exactly as it is live today (a mismatch re-creates resources)", () => {
    expect(PRODUCTION).toEqual({
      name: "production",
      worker: "remy-id",
      host: "remy-id.ubuntusoftware.net",
      database: { name: "remy-id-db" },
      kvTitle: "remy-id-kv",
      queues: ["remy-id-notices", "remy-id-provider-revocations", "remy-id-sign-in-codes"],
      rateLimitNamespaceOffset: 0,
      datasetSuffix: "",
      sender: "remy-id <remy-id@remy-id.ubuntusoftware.net>",
      vaultFolder: "Projects/remy-id",
      fnoxProfile: "default",
      secrets: { project: "remy-id", environment: "production" },
    });
  });

  it("derives staging's names as they are live today", () => {
    expect(STAGING).toEqual({
      name: "staging",
      worker: "remy-id-staging",
      host: "remy-id-staging.ubuntusoftware.net",
      database: { name: "remy-id-staging-db" },
      kvTitle: "remy-id-staging-kv",
      queues: [
        "remy-id-staging-notices",
        "remy-id-staging-provider-revocations",
        "remy-id-staging-sign-in-codes",
      ],
      rateLimitNamespaceOffset: 1000,
      datasetSuffix: "_staging",
      sender: "remy-id <remy-id@remy-id-staging.ubuntusoftware.net>",
      vaultFolder: "Projects/remy-id-staging",
      fnoxProfile: "staging",
      secrets: { project: "remy-id", environment: "staging" },
    });
  });

  it("writes no target's fact by hand: every target is deriveTarget(its name)", () => {
    for (const name of DEPLOY_TARGET_NAMES) {
      expect(DEPLOY_TARGETS[name], name).toEqual(deriveTarget(name));
    }
    const source = read("../src/lib/deploy-targets.ts");
    const block = /export const DEPLOY_TARGETS[^=]*= \{\n([\s\S]*?)\n\};/.exec(source)?.[1] ?? "";
    expect(block.split("\n")).toEqual(
      DEPLOY_TARGET_NAMES.map((name) => `  ${name}: deriveTarget("${name}"),`),
    );
    // No D1 or KV id in it either: those are looked up by name (src/lib/cloudflare-ids.ts).
    expect(source).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{32}/);
  });

  it("names the queues src/queues/ defines", () => {
    const files = readdirSync(new URL("../src/queues", import.meta.url))
      .filter((file) => file.endsWith(".ts"))
      .map((file) => file.replace(/\.ts$/, ""))
      .sort();
    expect([...REMY_ID_QUEUES].sort()).toEqual(files);
  });

  it("matches what void.lock.json recorded for production", () => {
    const LockSchema = z.object({
      resolved: z.object({
        name: z.string(),
        routes: z.array(z.object({ pattern: z.string() })),
        d1_databases: z.array(z.object({ database_name: z.string(), database_id: z.string() })),
        kv_namespaces: z.array(z.object({ id: z.string() })),
        analytics_engine_datasets: z.array(z.object({ dataset: z.string() })),
        vars: z.object({ __VOID_EMAIL_FROM: z.string() }),
      }),
    });
    const lock = LockSchema.parse(JSON.parse(read("../void.lock.json"))).resolved;
    // Committed in its production state (AGENTS.md); a staging run in this checkout skips it.
    if (lock.name !== PRODUCTION.worker) {
      return;
    }
    expect(lock.routes.map((route) => route.pattern)).toEqual([PRODUCTION.host]);
    expect(lock.d1_databases[0]?.database_name).toBe(PRODUCTION.database.name);
    expect(lock.d1_databases[0]?.database_id).toBe(CLOUDFLARE_IDS.production?.database);
    expect(lock.kv_namespaces[0]?.id).toBe(CLOUDFLARE_IDS.production?.kv);
    expect(lock.analytics_engine_datasets[0]?.dataset).toBe("remy_id_auth");
    expect(lock.vars.__VOID_EMAIL_FROM).toBe(PRODUCTION.sender);
  });

  it("keeps src/lib/cloudflare-ids.ts in the one form cli/cloudflare-ids.ts writes", () => {
    expect(read("../src/lib/cloudflare-ids.ts")).toBe(renderCloudflareIds(CLOUDFLARE_IDS));
    expect(CLOUDFLARE_IDS.production).toEqual({
      database: "856ec34a-9158-4257-95f7-02fa29c0f4ec",
      kv: "a44d1eece0254be699723283723b8245",
    });
  });

  it("gives each target's site (issuer, MCP, vault, provider names) its own address", () => {
    const site = remyIdSite(STAGING);
    expect(site.origin).toBe("https://remy-id-staging.ubuntusoftware.net");
    expect(site.issuer).toBe("https://remy-id-staging.ubuntusoftware.net/api/auth");
    expect(site.mcpUrl).toBe("https://remy-id-staging.ubuntusoftware.net/api/mcp");
    expect(site.vaultFolder).toBe(STAGING.vaultFolder);
    expect(site.clientName).toBe("remy-id-staging");
    expect(site.mcpClaudeCodeCommand).toContain("fnox -P staging exec");
    expect(remyIdSite(PRODUCTION).mcpUrl).toBe("https://remy-id.ubuntusoftware.net/api/mcp");
  });

  it("knows a deployed Worker's target from the request's host", () => {
    expect(deployTargetForUrl("https://remy-id-staging.ubuntusoftware.net/api/mcp")).toBe(STAGING);
    expect(deployTargetForUrl("https://remy-id-staging.gedw99.workers.dev/")).toBe(STAGING);
    expect(deployTargetForUrl("https://ab12cd34-remy-id-staging.gedw99.workers.dev/")).toBe(
      STAGING,
    );
    expect(deployTargetForUrl("https://remy-id.ubuntusoftware.net/")).toBe(PRODUCTION);
    expect(deployTargetForUrl("http://localhost:5173/")).toBe(PRODUCTION);
    expect(deployTargetForUrl(undefined)).toBe(PRODUCTION);
  });
});

describe("void.config.ts per target", () => {
  it("is today's production Worker when REMY_ID_TARGET is unset or production", async () => {
    for (const target of [undefined, "production"]) {
      const config = await configFor(target);
      const cf = config.cloudflare;
      expect(cf.name).toBe("remy-id");
      expect(cf.routes).toEqual([{ pattern: "remy-id.ubuntusoftware.net", custom_domain: true }]);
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
      expect(cf.analytics_engine_datasets).toEqual([
        { binding: "AUTH_EVENTS", dataset: "remy_id_auth" },
      ]);
      expect(config.email.from).toBe("remy-id <remy-id@remy-id.ubuntusoftware.net>");
    }
  });

  it("is a Worker of staging's own when REMY_ID_TARGET is staging", async () => {
    const prod = (await configFor("production")).cloudflare;
    const cf = (await configFor("staging")).cloudflare;
    expect(cf.name).toBe(STAGING.worker);
    expect(cf.routes.map((route) => route.pattern)).toEqual([STAGING.host]);
    expect(cf.d1_databases.map((db) => db.database_name)).toEqual([STAGING.database.name]);
    // Staging's own ids (or none, so `void deploy` adopts staging's names), never production's.
    expect(cf.d1_databases.map((db) => db.database_id)).toEqual([CLOUDFLARE_IDS.staging?.database]);
    expect(cf.d1_databases.map((db) => db.database_id)).not.toContain(
      CLOUDFLARE_IDS.production?.database,
    );
    expect(cf.kv_namespaces.map((kv) => kv.id)).not.toContain(CLOUDFLARE_IDS.production?.kv);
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
    for (const target of DEPLOY_TARGET_NAMES) {
      const keys = Object.keys((await configFor(target)).cloudflare);
      expect(keys, target).toEqual(expect.arrayContaining(PER_WORKER_KEYS));
    }
  });

  it("sends each target's mail from its own sender", async () => {
    for (const target of DEPLOY_TARGET_NAMES) {
      expect((await configFor(target)).email.from).toBe(DEPLOY_TARGETS[target].sender);
    }
  });

  it("stops on an unknown target", () => {
    expect(() => deployTarget("prod")).toThrow(/REMY_ID_TARGET/);
    expect(deployTarget(undefined)).toBe(PRODUCTION);
    expect(deployTarget("staging")).toBe(STAGING);
  });
});

describe("fnox.toml", () => {
  const text = read("../fnox.toml");
  const toml = tomlSections(text);

  it("has a profile per target that sets its name and reads its own vault folder", () => {
    expect(toml.get("secrets")?.get("REMY_ID_TARGET")).toBe('{ default = "production" }');
    expect(toml.get("providers.project")?.get("folder")).toBe(`"${PRODUCTION.vaultFolder}"`);
    for (const target of Object.values(DEPLOY_TARGETS).filter((t) => t.name !== "production")) {
      const profile = `profiles.${target.fnoxProfile}`;
      expect(toml.get(`${profile}.secrets`)?.get("REMY_ID_TARGET"), target.name).toBe(
        `{ default = "${target.name}" }`,
      );
      expect(toml.get(`${profile}.providers.project`)?.get("folder"), target.name).toBe(
        `"${target.vaultFolder}"`,
      );
      // A target adds no secret of its own from another provider (another target's folder).
      for (const [key, value] of toml.get(`${profile}.secrets`) ?? []) {
        expect(value, key).toMatch(/^\{ default = "[^"]*" \}$/);
      }
    }
  });

  it("names what the runner scrubs and what an environment keeps in its folder", () => {
    const managed = fnoxManagedNames(text);
    expect(managed).toEqual(
      expect.arrayContaining(["BETTER_AUTH_SECRET", "REMY_ID_TARGET", "TEST_SIGN_IN"]),
    );
    const project = fnoxProjectNames(text);
    expect(project).toEqual(
      expect.arrayContaining(["BETTER_AUTH_SECRET", "ADMIN_EMAILS", "MCP_CLIENT_SECRET"]),
    );
    expect(project).not.toContain("CLOUDFLARE_API_TOKEN");
    expect(project).not.toContain("TEST_SIGN_IN");
  });
});

describe("the target runner (cli/target.ts)", () => {
  it("picks production unless --target names another, and refuses typos", () => {
    expect(pickTarget(["--sync"])).toEqual({
      target: PRODUCTION,
      explicit: false,
      rest: ["--sync"],
    });
    expect(pickTarget(["--sync", "--target", "staging"])).toEqual({
      target: STAGING,
      explicit: true,
      rest: ["--sync"],
    });
    expect(pickTarget(["--target=staging", "x"])).toMatchObject({ target: STAGING, rest: ["x"] });
    expect(pickTarget(["--target-dir", "../app"])).toMatchObject({ target: PRODUCTION });
    expect(pickTarget(["--target", "stagin"])).toHaveProperty("error");
    expect(pickTarget(["--target"])).toHaveProperty("error");
    expect(pickTarget(["--target", "staging", "--target", "production"])).toHaveProperty("error");
  });

  it("runs under the target's profile, always named, and drops what the shell had", () => {
    expect(runnerCommand(PRODUCTION, true, ["bun", "cli/setup.ts"])).toEqual([
      "fnox",
      "-P",
      "default",
      "exec",
      "--",
      "bun",
      "cli/setup.ts",
    ]);
    expect(runnerCommand(STAGING, true, ["void", "deploy"])).toEqual([
      "fnox",
      "-P",
      "staging",
      "exec",
      "--",
      "void",
      "deploy",
    ]);
    expect(runnerCommand(STAGING, false, ["bun", "cli/check-live.ts"])).toEqual([
      "bun",
      "cli/check-live.ts",
    ]);
    const env = runnerEnv(
      {
        PATH: "/bin",
        REMY_ID_TARGET: "staging",
        FNOX_PROFILE: "staging",
        REMY_ID_VAULT: "sigillo",
        TEST_SIGN_IN: "on",
        BETTER_AUTH_SECRET: "x",
      },
      PRODUCTION,
      true,
      ["TEST_SIGN_IN", "BETTER_AUTH_SECRET"],
    );
    expect(env).toEqual({ PATH: "/bin" });
    expect(runnerEnv({}, STAGING, false).REMY_ID_TARGET).toBe("staging");
    expect(parseRunnerArgs(["--no-vault", "bun", "x.ts"])).toEqual({
      vault: false,
      fnox: false,
      command: ["bun", "x.ts"],
    });
    expect(parseRunnerArgs(["--fnox", "bun", "x.ts"])).toEqual({
      vault: true,
      fnox: true,
      command: ["bun", "x.ts"],
    });
    expect(parseRunnerArgs(["--vault", "bun"])).toHaveProperty("error");
    expect(parseRunnerArgs(["--no-vault", "--fnox", "bun"])).toHaveProperty("error");
  });

  it("writes commands as a person types them for the target", () => {
    expect(targetCommand("bun run setup google -- --wizard", PRODUCTION)).toBe(
      "bun run setup google -- --wizard",
    );
    expect(targetCommand("bun run setup google -- --wizard", STAGING)).toBe(
      "bun run setup google -- --wizard --target staging",
    );
    expect(targetCommand("bun run doctor", STAGING)).toBe("bun run doctor -- --target staging");
  });
});

describe("package.json", () => {
  const scripts = packageScripts();
  /** Scripts that never reach a target: local tools only. */
  const LOCAL_ONLY = new Set([
    // The gate: production unless the runner already picked a target (cli/lock-sender.ts).
    "check",
    "upgrade:check",
    "scale:seed",
    "scale:measure",
    "scale:indexes",
    "scale:clean",
    "fake:providers",
    // Compiles the remy-id binary; its commands go through the runner (tests/remy-id-cli.test.ts).
    "build:cli",
  ]);

  it("has no staging-only script: --target picks the target for every script", () => {
    for (const [name, command] of scripts) {
      expect(name, command).not.toMatch(/staging/);
      expect(command, name).not.toMatch(/staging|REMY_ID_TARGET=|REMY_ID_URL=/);
    }
  });

  it("sends every script that reaches a target through the runner, and nothing to fnox directly", () => {
    for (const [name, command] of scripts) {
      expect(command, name).not.toMatch(/(^|&& )fnox /);
      const reaches =
        /\bcli\/|clients\/examples\/signin\/prove|\bvoid (deploy|connect|email|secret|project|db execute)|\bvp dev\b/.test(
          command,
        );
      if (reaches && !LOCAL_ONLY.has(name)) {
        expect(command, name).toMatch(/(^|&& )bun cli\/target\.ts /);
      }
    }
    expect(scripts.get("deploy")).toBe("bun cli/target.ts bun cli/deploy.ts");
    expect(scripts.get("smoke")).toBe("bun cli/target.ts --no-vault bun cli/check-live.ts");
    expect(scripts.get("void")).toBe("bun cli/target.ts void");
  });

  it("reads fnox past Sigillo's tokens only for the move, which copies fnox into Sigillo", () => {
    const pastSigillo = [...scripts].filter(([, command]) => /target\.ts --fnox /.test(command));
    expect(pastSigillo).toEqual([
      ["secrets:move", "bun cli/target.ts --fnox bun cli/secrets-move.ts"],
    ]);
  });

  it("leaves every target fact to src/lib/deploy-targets.ts: no CLI hard-codes a target", () => {
    const cliDir = new URL("../cli/", import.meta.url);
    for (const file of readdirSync(cliDir).filter((f) => f.endsWith(".ts"))) {
      const code = readFileSync(new URL(file, cliDir), "utf8")
        .split("\n")
        .filter((line) => !/^\s*(\/\/|\*|\/\*\*)/.test(line))
        .join("\n");
      expect(code, file).not.toMatch(/ubuntusoftware\.net|Projects\/remy-id|gedw99/);
      // The runner itself names the profile it runs under.
      if (file !== "target-args.ts" && file !== "target.ts") {
        expect(code, file).not.toMatch(/DEPLOY_TARGETS\.(production|staging)|fnox -P|fnox exec/);
      }
    }
  });
});
