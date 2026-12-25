// The instance's targets (AGENTS.md "Staging: deploy there first"; src/lib/deploy-targets.ts):
// every fact about a target follows from the instance (remy-id.instance.json) and its name by one
// convention, each target's void.config.ts names its own Worker, custom domain, D1, KV, rate-limit
// namespaces, Analytics Engine dataset, email sender and Worker var with the ids its names resolve
// to (the instance's state), the Worker answers for its own target and never another instance's,
// and the target runner (cli/target.ts) is the one way to pick a target: every script that reaches
// one goes through it, no staging-only script comes back, and no CLI hard-codes a target or picks
// one by name. Expectations come from the instance and the fixtures in tests/_instance.ts; only
// tests/instance.test.ts pins our own instance's names.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { CLOUDFLARE_IDS_FILE, readInstanceState } from "../cli/cloudflare-ids";
import {
  fnoxManagedNames,
  fnoxProjectNames,
  parseRunnerArgs,
  pickTarget,
  runnerCommand,
  runnerEnv,
} from "../cli/target-args";
import { AUTH_LIMITERS } from "../src/lib/auth-rate-limits";
import {
  DEFAULT_TARGET,
  DEPLOY_TARGETS,
  DEPLOY_TARGET_NAMES,
  REMY_ID_QUEUES,
  WORKER_TARGET_VAR,
  deployTarget,
  deployTargetForUrl,
  deriveTarget,
  targetCommand,
  targetOrigins,
} from "../src/lib/deploy-targets";
import { INSTANCE } from "../src/lib/instance";
import { parseInstanceState, renderInstanceState } from "../src/lib/instance-state";
import { remyIdSite } from "../src/lib/setup-spec";
import {
  ACME_PRODUCTION,
  ACME_STAGING,
  ACME_TARGETS,
  ODD_LIVE,
  ODD_PRODUCTION,
  ODD_TARGETS,
} from "./_instance";

const ROOT = join(import.meta.dirname, "..");

function read(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

/** Every .ts/.tsx file under `dir` (repo-relative), Paraglide's compiled output left out. */
function codeFiles(dir: string): Array<string> {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (statSync(join(ROOT, path)).isDirectory()) {
      return path === "src/paraglide" ? [] : codeFiles(path);
    }
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** A file's code without its comment lines. */
function codeOf(file: string): string {
  return readFileSync(join(ROOT, file), "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*\*)/.test(line))
    .join("\n");
}

/** Every target but the default one (ours: staging). */
const OTHERS = Object.values(DEPLOY_TARGETS).filter((target) => !target.isDefault);
/** The ids the Setup CLI recorded for this instance (src/lib/instance-state.ts). */
const STATE = readInstanceState();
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

/** The fixture instances' Worker resolution (deployTargetForUrl over their targets). */
function acmeTargetFor(url: string | undefined, configured?: string) {
  return deployTargetForUrl(url, configured, ACME_TARGETS);
}

function oddTargetFor(url: string | undefined, configured?: string) {
  return deployTargetForUrl(url, configured, ODD_TARGETS);
}

const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });

function packageScripts(): Map<string, string> {
  const text = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  return new Map(Object.entries(PackageSchema.parse(JSON.parse(text)).scripts));
}

describe("the naming convention", () => {
  it("derives every target from the instance and its name, the first one the default", () => {
    expect(DEPLOY_TARGET_NAMES).toEqual(INSTANCE.environments.map((e) => e.name));
    expect(Object.keys(DEPLOY_TARGETS)).toEqual(DEPLOY_TARGET_NAMES);
    for (const [index, name] of DEPLOY_TARGET_NAMES.entries()) {
      const target = DEPLOY_TARGETS[name];
      expect(target, name).toEqual(deriveTarget(name));
      expect(target?.isDefault, name).toBe(index === 0);
      expect(target?.protected, name).toBe(INSTANCE.environments[index]?.protected);
    }
    expect(DEFAULT_TARGET).toBe(DEPLOY_TARGETS[DEPLOY_TARGET_NAMES[0] ?? ""]);
    expect(() => deriveTarget("no-such-environment")).toThrow(/not an environment/);
  });

  it("names no environment, domain or id itself: those are the instance's", () => {
    const source = codeOf("src/lib/deploy-targets.ts");
    expect(source).not.toMatch(/"staging"|=== "production"|ubuntusoftware|gedw99/);
    // No D1 or KV id either: those are looked up by name (src/lib/instance-state.ts).
    expect(source).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{32}/);
  });

  it("names the queues src/queues/ defines", () => {
    const files = readdirSync(new URL("../src/queues", import.meta.url))
      .filter((file) => file.endsWith(".ts"))
      .map((file) => file.replace(/\.ts$/, ""))
      .sort();
    expect([...REMY_ID_QUEUES].sort()).toEqual(files);
  });

  it("matches what void.lock.json recorded for the default target", () => {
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
    // Committed in the default target's state (AGENTS.md); a staging run in this checkout skips it.
    if (lock.name !== DEFAULT_TARGET.worker) {
      return;
    }
    const ids = STATE.cloudflareIds[DEFAULT_TARGET.name];
    expect(lock.routes.map((route) => route.pattern)).toEqual([DEFAULT_TARGET.host]);
    expect(lock.d1_databases[0]?.database_name).toBe(DEFAULT_TARGET.database.name);
    expect(lock.d1_databases[0]?.database_id).toBe(ids?.database);
    expect(lock.kv_namespaces[0]?.id).toBe(ids?.kv);
    expect(lock.analytics_engine_datasets[0]?.dataset).toBe(DEFAULT_TARGET.dataset);
    expect(lock.vars.__VOID_EMAIL_FROM).toBe(DEFAULT_TARGET.sender);
  });

  it("keeps the instance's state in the one form cli/cloudflare-ids.ts writes, outside src/", () => {
    expect(CLOUDFLARE_IDS_FILE).toBe(`instance-state/${DEFAULT_TARGET.host}.json`);
    expect(existsSync(join(ROOT, "src/lib/cloudflare-ids.ts"))).toBe(false);
    const path = join(ROOT, CLOUDFLARE_IDS_FILE);
    if (!existsSync(path)) {
      // A new instance: no deploy has recorded anything yet.
      expect(STATE.cloudflareIds).toEqual({});
      return;
    }
    const text = readFileSync(path, "utf8");
    expect(text).toBe(renderInstanceState(parseInstanceState(text)));
    for (const name of Object.keys(STATE.cloudflareIds)) {
      expect(DEPLOY_TARGET_NAMES, name).toContain(name);
    }
  });

  it("gives each target's site (issuer, MCP, vault, provider names) its own address", () => {
    for (const target of [...Object.values(DEPLOY_TARGETS), ...Object.values(ACME_TARGETS)]) {
      const site = remyIdSite(target);
      expect(site.origin).toBe(`https://${target.host}`);
      expect(site.origins).toEqual(targetOrigins(target));
      expect(site.issuer).toBe(`https://${target.host}/api/auth`);
      expect(site.mcpUrl).toBe(`https://${target.host}/api/mcp`);
      expect(site.vaultFolder).toBe(target.vaultFolder);
      expect(site.clientName).toBe(target.worker);
      // A public client: nothing from the secrets store, so no fnox and no --client-secret.
      expect(site.mcpClaudeCodeCommand).toBe(
        `claude mcp add --transport http --client-id remy-id-mcp --callback-port 33418 ${target.worker} ${site.mcpUrl}`,
      );
    }
    expect(remyIdSite(ACME_STAGING).origins).toEqual([
      "https://acme-id-staging.id.example.com",
      "https://acme-id-staging.acme.workers.dev",
    ]);
    // Without a workers.dev subdomain in the instance, only the custom domain.
    expect(remyIdSite(ODD_PRODUCTION).origins).toEqual(["https://odd-production.odd.test"]);
  });

  it("knows a deployed Worker's target from the request's host, else its own, never another instance's", () => {
    for (const target of Object.values(DEPLOY_TARGETS)) {
      expect(deployTargetForUrl(`https://${target.host}/api/mcp`, undefined)).toBe(target);
    }
    const at = acmeTargetFor;
    expect(at("https://acme-id-staging.id.example.com/api/mcp")).toBe(ACME_STAGING);
    expect(at("https://acme-id-staging.acme.workers.dev/")).toBe(ACME_STAGING);
    expect(at("https://ab12cd34-acme-id-staging.acme.workers.dev/")).toBe(ACME_STAGING);
    expect(at("https://acme-id.id.example.com/", "staging")).toBe(ACME_PRODUCTION);
    // Any other host: the target the Worker was deployed as (its WORKER_TARGET_VAR), else the
    // default one, always one of this instance's.
    expect(at("http://localhost:5173/")).toBe(ACME_PRODUCTION);
    expect(at("http://localhost:5173/", "staging")).toBe(ACME_STAGING);
    expect(at(undefined, "staging")).toBe(ACME_STAGING);
    expect(at(undefined, "no-such-target")).toBe(ACME_PRODUCTION);
    for (const ours of Object.values(DEPLOY_TARGETS)) {
      expect(Object.values(ACME_TARGETS)).toContain(at(`https://${ours.host}/`, ours.name));
    }
    // An instance that doesn't name its workers.dev subdomain: the var says which target it is.
    const odd = oddTargetFor;
    expect(odd("https://odd-production.odd.test/")).toBe(ODD_PRODUCTION);
    expect(odd("https://odd-production.someone.workers.dev/", "production")).toBe(ODD_PRODUCTION);
    expect(odd("https://odd-production.someone.workers.dev/")).toBe(ODD_LIVE);
  });
});

describe("void.config.ts per target", () => {
  it("is the default target's Worker when REMY_ID_TARGET is unset or names it", async () => {
    const ids = STATE.cloudflareIds[DEFAULT_TARGET.name] ?? {};
    for (const target of [undefined, DEFAULT_TARGET.name]) {
      const config = await configFor(target);
      const cf = config.cloudflare;
      expect(cf.name).toBe(DEFAULT_TARGET.worker);
      expect(cf.routes).toEqual([{ pattern: DEFAULT_TARGET.host, custom_domain: true }]);
      expect(cf.d1_databases).toEqual([
        {
          binding: "DB",
          database_name: DEFAULT_TARGET.database.name,
          ...(ids.database ? { database_id: ids.database } : null),
          migrations_dir: "./src/db/migrations",
        },
      ]);
      expect(cf.kv_namespaces).toEqual([{ binding: "KV", ...(ids.kv ? { id: ids.kv } : null) }]);
      expect(cf.ratelimits).toEqual(Object.values(AUTH_LIMITERS));
      expect(cf.analytics_engine_datasets).toEqual([
        { binding: "AUTH_EVENTS", dataset: DEFAULT_TARGET.dataset },
      ]);
      expect(config.email.from).toBe(DEFAULT_TARGET.sender);
    }
  });

  it("is a Worker of each other target's own", async () => {
    const prod = (await configFor(DEFAULT_TARGET.name)).cloudflare;
    const prodIds = STATE.cloudflareIds[DEFAULT_TARGET.name] ?? {};
    for (const target of OTHERS) {
      const cf = (await configFor(target.name)).cloudflare;
      expect(cf.name).toBe(target.worker);
      expect(cf.routes.map((route) => route.pattern)).toEqual([target.host]);
      expect(cf.d1_databases.map((db) => db.database_name)).toEqual([target.database.name]);
      // Its own ids (or none, so `void deploy` adopts its names), never the default target's.
      expect(cf.d1_databases.map((db) => db.database_id)).toEqual([
        STATE.cloudflareIds[target.name]?.database,
      ]);
      if (prodIds.database) {
        expect(cf.d1_databases.map((db) => db.database_id)).not.toContain(prodIds.database);
      }
      if (prodIds.kv) {
        expect(cf.kv_namespaces.map((kv) => kv.id)).not.toContain(prodIds.kv);
      }
      // The same limiters, counting in namespaces of their own.
      expect(cf.ratelimits.map((limit) => limit.name)).toEqual(
        prod.ratelimits.map((limit) => limit.name),
      );
      const prodNamespaces = new Set(prod.ratelimits.map((limit) => limit.namespace_id));
      expect(cf.ratelimits.filter((limit) => prodNamespaces.has(limit.namespace_id))).toEqual([]);
      // The same dataset bindings, written to datasets of their own.
      expect(cf.analytics_engine_datasets.map((ds) => ds.binding)).toEqual(
        prod.analytics_engine_datasets.map((ds) => ds.binding),
      );
      const prodDatasets = new Set(prod.analytics_engine_datasets.map((ds) => ds.dataset));
      expect(cf.analytics_engine_datasets.filter((ds) => prodDatasets.has(ds.dataset))).toEqual([]);
    }
  });

  it("sets every per-Worker key on every target, so void.lock.json can't fill one in", async () => {
    for (const target of DEPLOY_TARGET_NAMES) {
      const keys = Object.keys((await configFor(target)).cloudflare);
      expect(keys, target).toEqual(expect.arrayContaining(PER_WORKER_KEYS));
    }
  });

  it("sends each target's mail from its own sender, and tells its Worker which target it is", async () => {
    for (const target of DEPLOY_TARGET_NAMES) {
      const config = await configFor(target);
      expect(config.email.from).toBe(DEPLOY_TARGETS[target]?.sender);
      expect(config.worker.vars).toEqual({ [WORKER_TARGET_VAR]: target });
    }
  });

  it("stops on an unknown target", () => {
    expect(() => deployTarget("no-such-target")).toThrow(/REMY_ID_TARGET/);
    expect(deployTarget(undefined)).toBe(DEFAULT_TARGET);
    expect(deployTarget("")).toBe(DEFAULT_TARGET);
    for (const target of Object.values(DEPLOY_TARGETS)) {
      expect(deployTarget(target.name)).toBe(target);
    }
  });
});

describe("fnox.toml", () => {
  const text = read("../fnox.toml");
  const toml = tomlSections(text);

  it("has a profile per target that sets its name and reads its own vault folder", () => {
    expect(toml.get("secrets")?.get("REMY_ID_TARGET")).toBe(
      `{ default = "${DEFAULT_TARGET.name}" }`,
    );
    expect(toml.get("providers.project")?.get("folder")).toBe(`"${DEFAULT_TARGET.vaultFolder}"`);
    for (const target of OTHERS) {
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
  it("picks the default target unless --target names another, and refuses typos", () => {
    expect(pickTarget(["--sync"])).toEqual({
      target: DEFAULT_TARGET,
      explicit: false,
      rest: ["--sync"],
    });
    for (const target of OTHERS) {
      expect(pickTarget(["--sync", "--target", target.name])).toEqual({
        target,
        explicit: true,
        rest: ["--sync"],
      });
      expect(pickTarget([`--target=${target.name}`, "x"])).toMatchObject({ target, rest: ["x"] });
      expect(pickTarget(["--target", target.name, "--target", DEFAULT_TARGET.name])).toHaveProperty(
        "error",
      );
    }
    expect(pickTarget(["--target-dir", "../app"])).toMatchObject({ target: DEFAULT_TARGET });
    expect(pickTarget(["--target", "no-such-target"])).toHaveProperty("error");
    expect(pickTarget(["--target"])).toHaveProperty("error");
  });

  it("runs under the target's profile, always named, and drops what the shell had", () => {
    expect(runnerCommand(DEFAULT_TARGET, true, ["bun", "cli/setup.ts"])).toEqual([
      "fnox",
      "-P",
      "default",
      "exec",
      "--",
      "bun",
      "cli/setup.ts",
    ]);
    expect(runnerCommand(ACME_STAGING, true, ["void", "deploy"])).toEqual([
      "fnox",
      "-P",
      "staging",
      "exec",
      "--",
      "void",
      "deploy",
    ]);
    // The default environment's profile is "default", whatever it is called.
    expect(runnerCommand(ODD_LIVE, true, ["void"])).toEqual([
      "fnox",
      "-P",
      "default",
      "exec",
      "--",
      "void",
    ]);
    expect(runnerCommand(ACME_STAGING, false, ["bun", "cli/check-live.ts"])).toEqual([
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
      DEFAULT_TARGET,
      true,
      ["TEST_SIGN_IN", "BETTER_AUTH_SECRET"],
    );
    expect(env).toEqual({ PATH: "/bin" });
    expect(runnerEnv({}, ACME_STAGING, false).REMY_ID_TARGET).toBe("staging");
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

  it("writes commands as a person types them for the target (the default one needs no flag)", () => {
    expect(targetCommand("bun run setup google -- --wizard", ACME_PRODUCTION)).toBe(
      "bun run setup google -- --wizard",
    );
    expect(targetCommand("bun run setup google -- --wizard", ACME_STAGING)).toBe(
      "bun run setup google -- --wizard --target staging",
    );
    expect(targetCommand("bun run doctor", ACME_STAGING)).toBe(
      "bun run doctor -- --target staging",
    );
    // By position, not by name: ODD's unprotected "production" is not its default.
    expect(targetCommand("bun run doctor", ODD_LIVE)).toBe("bun run doctor");
    expect(targetCommand("bun run doctor", ODD_PRODUCTION)).toBe(
      "bun run doctor -- --target production",
    );
  });
});

describe("the secrets store the runner reads (cli/secret-store.ts)", () => {
  /** Bun itself (tests run under Node), past any shim. */
  const bun = realpathSync(
    (process.env.PATH ?? "")
      .split(delimiter)
      .map((dir) => join(dir, "bun"))
      .find((path) => existsSync(path)) ?? "bun",
  );
  /**
   * `bun cli/target.ts <command>` on the default target with this environment and a `fnox` first on
   * PATH that only leaves a mark: the command prints what it was handed.
   */
  function runner(
    env: Record<string, string>,
    options: { home?: (dir: string) => Record<string, string>; show?: Array<string> } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "remy-id-runner-"));
    try {
      const mark = join(dir, "fnox-ran");
      const fnox = join(dir, "fnox");
      writeFileSync(fnox, `#!/bin/sh\ntouch "${mark}"\nexit 1\n`);
      chmodSync(fnox, 0o755);
      const fromHome = options.home?.(dir) ?? {};
      const shown = [
        "REMY_ID_VAULT",
        "REMY_ID_TARGET",
        "CLOUDFLARE_ACCOUNT_ID",
        "ADMIN_EMAILS",
        ...(options.show ?? []),
      ];
      const done = spawnSync(
        bun,
        [
          "cli/target.ts",
          bun,
          "-e",
          `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(shown)}.map((n) => [n, process.env[n] ?? null]))))`,
        ],
        {
          cwd: ROOT,
          env: {
            PATH: [dir, dirname(bun), "/usr/bin", "/bin"].join(delimiter),
            HOME: dir,
            ...fromHome,
            ...env,
          },
          stdio: ["ignore", "pipe", "pipe"],
          encoding: "utf8",
          timeout: 20_000,
        },
      );
      return { code: done.status, out: done.stdout, err: done.stderr, fnoxRan: existsSync(mark) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("is the instance's (ours: fnox, so Sigillo or NodeWarden as before); a new instance's is env", () => {
    expect(INSTANCE.secretsStore).toBe("fnox");
    expect(remyIdSite(DEFAULT_TARGET).target.fnoxProfile).toBe("default");
    expect(deriveTarget(ACME_STAGING.name).fnoxProfile).toBe("staging");
  });

  it("with the env store hands the command the shell's values, never running fnox", () => {
    const ran = runner({
      REMY_ID_VAULT: "env",
      CLOUDFLARE_API_TOKEN: "not-a-real-token",
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      ADMIN_EMAILS: "staff@example.com",
      REMY_ID_TARGET: "elsewhere",
    });
    expect(ran.err).not.toContain("not-a-real-token");
    expect(ran.code, ran.err).toBe(0);
    expect(JSON.parse(ran.out)).toEqual({
      REMY_ID_VAULT: "env",
      REMY_ID_TARGET: DEFAULT_TARGET.name,
      CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      ADMIN_EMAILS: "staff@example.com",
    });
    expect(ran.fnoxRan).toBe(false);
  });

  it("with the env store and no Cloudflare token, stops before anything runs, naming it", () => {
    const ran = runner({ REMY_ID_VAULT: "env" });
    expect(ran.code).toBe(2);
    expect(ran.err).toContain("CLOUDFLARE_API_TOKEN is not set");
    expect(ran.out).toBe("");
    expect(ran.fnoxRan).toBe(false);
  });

  it("with the env store and no token, hands the command the token of a wrangler login in this home", () => {
    // A temporary home with a fresh wrangler login (cli/cloudflare-login.ts): never the real one.
    const ran = runner(
      { REMY_ID_VAULT: "env", CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef" },
      {
        home: (dir) => {
          const config = join(dir, "xdg", ".wrangler", "config");
          mkdirSync(config, { recursive: true });
          writeFileSync(
            join(config, "default.toml"),
            `oauth_token = "login-token"\nexpiration_time = "${new Date(Date.now() + 3_600_000).toISOString()}"\nrefresh_token = "r"\n`,
          );
          return { XDG_CONFIG_HOME: join(dir, "xdg") };
        },
        show: ["CLOUDFLARE_API_TOKEN", "REMY_ID_CLOUDFLARE_LOGIN"],
      },
    );
    expect(ran.code, ran.err).toBe(0);
    expect(JSON.parse(ran.out)).toMatchObject({
      CLOUDFLARE_API_TOKEN: "login-token",
      REMY_ID_CLOUDFLARE_LOGIN: "wrangler",
    });
    expect(ran.err).toContain("Cloudflare token from your wrangler login");
    expect(ran.err).not.toContain("login-token");
  });

  it("with the env store, no token and no login, links to a token form with what the walk needs", () => {
    const ran = runner({ REMY_ID_VAULT: "env", REMY_ID_CLOUDFLARE_LOGIN: "wrangler" });
    expect(ran.code).toBe(2);
    expect(ran.err).toContain("there is no Cloudflare login on this computer");
    expect(ran.err).toContain("https://dash.cloudflare.com/?to=");
    expect(ran.err).toContain("permissionGroupKeys=");
    expect(ran.out).toBe("");
  });

  it("refuses a REMY_ID_VAULT that names no store", () => {
    const bogus = runner({ REMY_ID_VAULT: "bitwarden" });
    expect(bogus.code).toBe(2);
    expect(bogus.err).toContain("REMY_ID_VAULT=bitwarden in this shell is not a secrets store");
    expect(bogus.fnoxRan).toBe(false);
  });

  it("under fnox (ours, without Sigillo's tokens) still runs the command through fnox -P", () => {
    // REMY_ID_VAULT=fnox skips the keychain lookup; the fake fnox leaves its mark and fails.
    const ran = runner({ REMY_ID_VAULT: "fnox" });
    expect(ran.fnoxRan).toBe(true);
    expect(ran.out).toBe("");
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
    // A fake Cloudflare API on a local port, for proving a self-host without an account.
    "fake:cloudflare",
    // Compiles the remy-id binary; its commands go through the runner (tests/remy-id-cli.test.ts).
    "build:cli",
    // Runs examples/ against a Remy ID built and started on this machine (examples/check.test.ts).
    "examples:check",
    // The release's Worker bundle, built with a placeholder instance: no target's values in it.
    "build:bundle",
  ]);

  it("has no staging-only script: --target picks the target for every script", () => {
    // Any of the instance's targets, named in a script, would make it that target's alone.
    const named = new RegExp(`--target[ =](${DEPLOY_TARGET_NAMES.join("|")})\\b`);
    for (const [name, command] of scripts) {
      expect(name, command).not.toMatch(/staging/);
      expect(command, name).not.toMatch(/staging|REMY_ID_TARGET=|REMY_ID_URL=/);
      expect(command, name).not.toMatch(named);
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
    for (const file of codeFiles("cli")) {
      const code = codeOf(file);
      expect(code, file).not.toMatch(/ubuntusoftware\.net|Projects\/remy-id|gedw99/);
      // The runner itself names the profile it runs under.
      if (file !== "cli/target-args.ts" && file !== "cli/target.ts") {
        expect(code, file).not.toMatch(/DEPLOY_TARGETS\.(production|staging)|fnox -P|fnox exec/);
      }
    }
  });
});

describe("protected, not production by name (remy-id.instance.json)", () => {
  it("no code picks a target by its name: what a target may do is its `protected` and `isDefault`", () => {
    for (const file of [...codeFiles("cli"), ...codeFiles("src")]) {
      // Sigillo's shared project has one environment, called production (plans/secrets.md): a
      // place in a store, not a target.
      const code = codeOf(file)
        .split("\n")
        .filter((line) => !/SHARED_SECRETS: SecretsPlace = /.test(line))
        .join("\n");
      expect(code, file).not.toMatch(/["'`](production|staging)["'`]/);
    }
  });
});
