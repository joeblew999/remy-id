// The instance (remy-id.instance.json, src/lib/instance.ts): one Remy ID installation's settings,
// from which every name follows (src/lib/deploy-targets.ts).
//
// "Our instance" below is the one place that pins our own live names, byte for byte: a mismatch
// would make a deploy re-create our resources or move our address. A fork that runs its own
// instance replaces that block's values with its own; every other test derives its expectations
// from the instance or from the fixtures in tests/_instance.ts.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { readInstanceState } from "../cli/cloudflare-ids";
import { AUTH_LIMITERS } from "../src/lib/auth-rate-limits";
import { DEPLOY_TARGETS, deriveTarget, targetRateLimits } from "../src/lib/deploy-targets";
import {
  INSTANCE,
  RATE_LIMIT_BLOCK,
  derivedRateLimitOffset,
  parseInstance,
} from "../src/lib/instance";
import { instanceStateFile } from "../src/lib/instance-state";
import { WORKER_INSTANCE_VAR } from "../src/lib/deploy-targets";
import { workerInstance } from "../src/lib/worker-site";
import {
  REMY_ID_PRIVACY_URL,
  claudeCodeCommand,
  remyIdSite,
  secretsStoreFacts,
} from "../src/lib/setup-spec";
import { ACME, ACME_PRODUCTION, ACME_STAGING, ODD, ODD_LIVE, ODD_PRODUCTION } from "./_instance";

const ROOT = join(import.meta.dirname, "..");

/** Why parseInstance refuses `value`, or null when it takes it. */
function problem(value: unknown): string | null {
  try {
    parseInstance(value, "test.json");
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Every .ts/.tsx file under `dir`, Paraglide's compiled output left out. */
function codeFiles(dir: string): Array<string> {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (statSync(join(ROOT, path)).isDirectory()) {
      return path === "src/paraglide" ? [] : codeFiles(path);
    }
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("our instance: every derived name is the live one (a fork puts its own values here)", () => {
  it("is our settings file", () => {
    expect(INSTANCE).toEqual({
      service: "remy-id",
      domain: "ubuntusoftware.net",
      zone: "ubuntusoftware.net",
      environments: [
        { name: "production", protected: true },
        { name: "staging", protected: false },
      ],
      workersDevSubdomain: "gedw99",
      secretsOrigin: "https://secrets.ubuntusoftware.net",
      // Ours stays on fnox (NodeWarden, or Sigillo when this Mac's keychain holds its tokens).
      secretsStore: "fnox",
      privacyUrl: "https://ubuntusoftware.net/privacy-policy",
      senderName: "remy-id",
      // Pinned, so production and staging keep counting in the ids they had (1001–1007, 2001–2007).
      rateLimitOffset: 0,
    });
    expect(REMY_ID_PRIVACY_URL).toBe("https://ubuntusoftware.net/privacy-policy");
  });

  it("derives production's every name exactly as it is live today", () => {
    expect(DEPLOY_TARGETS.production).toEqual({
      name: "production",
      isDefault: true,
      protected: true,
      worker: "remy-id",
      host: "remy-id.ubuntusoftware.net",
      zone: "ubuntusoftware.net",
      workersDev: "remy-id.gedw99.workers.dev",
      database: { name: "remy-id-db" },
      kvTitle: "remy-id-kv",
      isrCacheTitle: "remy-id-isr-cache",
      queues: ["remy-id-notices", "remy-id-provider-revocations", "remy-id-sign-in-codes"],
      rateLimitNamespaceOffset: 0,
      dataset: "remy_id_auth",
      sender: "remy-id <remy-id@remy-id.ubuntusoftware.net>",
      vaultFolder: "Projects/remy-id",
      fnoxProfile: "default",
      secrets: { project: "remy-id", environment: "production" },
    });
  });

  it("derives staging's names as they are live today", () => {
    expect(DEPLOY_TARGETS.staging).toEqual({
      name: "staging",
      isDefault: false,
      protected: false,
      worker: "remy-id-staging",
      host: "remy-id-staging.ubuntusoftware.net",
      zone: "ubuntusoftware.net",
      workersDev: "remy-id-staging.gedw99.workers.dev",
      database: { name: "remy-id-staging-db" },
      kvTitle: "remy-id-staging-kv",
      isrCacheTitle: "remy-id-staging-isr-cache",
      queues: [
        "remy-id-staging-notices",
        "remy-id-staging-provider-revocations",
        "remy-id-staging-sign-in-codes",
      ],
      rateLimitNamespaceOffset: 1000,
      dataset: "remy_id_auth_staging",
      sender: "remy-id <remy-id@remy-id-staging.ubuntusoftware.net>",
      vaultFolder: "Projects/remy-id-staging",
      fnoxProfile: "staging",
      secrets: { project: "remy-id", environment: "staging" },
    });
  });

  it("gives each its live addresses: origins, issuer, MCP and the workers.dev host", () => {
    const production = remyIdSite(deriveTarget("production"));
    expect(production.origins).toEqual([
      "https://remy-id.ubuntusoftware.net",
      "https://remy-id.gedw99.workers.dev",
    ]);
    expect(production.issuer).toBe("https://remy-id.ubuntusoftware.net/api/auth");
    expect(production.mcpUrl).toBe("https://remy-id.ubuntusoftware.net/api/mcp");
    expect(production.mcpClaudeCodeCommand).toBe(
      "fnox -P default exec -- claude mcp add --transport http --client-id remy-id-mcp --client-secret --callback-port 33418 remy-id https://remy-id.ubuntusoftware.net/api/mcp",
    );
    const staging = remyIdSite(deriveTarget("staging"));
    expect(staging.origins).toEqual([
      "https://remy-id-staging.ubuntusoftware.net",
      "https://remy-id-staging.gedw99.workers.dev",
    ]);
    expect(staging.mcpUrl).toBe("https://remy-id-staging.ubuntusoftware.net/api/mcp");
    expect(staging.mcpClaudeCodeCommand).toContain("fnox -P staging exec");
    // Staff read where each target's secrets live; the Worker can't see which store a run used.
    expect(production.secretsStore).toEqual({
      kind: "fnox",
      label: "NodeWarden (through fnox)",
      place:
        "Projects/remy-id, or Sigillo remy-id/production when this Mac's keychain holds its tokens",
    });
    expect(staging.secretsStore.place).toMatch(
      /^Projects\/remy-id-staging, or Sigillo remy-id\/staging /,
    );
    // Production sends from its own sending subdomain; never id.ubuntusoftware.net, another
    // identity provider's.
    expect(production.target.sender).not.toContain("@id.ubuntusoftware.net");
  });

  it("keeps the rate-limit namespaces live today (1001–1008, staging 2001–2008)", () => {
    const limits = Object.values(AUTH_LIMITERS);
    const ids = (name: string) =>
      targetRateLimits(deriveTarget(name), limits).map((l) => l.namespace_id);
    expect(ids("production")).toEqual([
      "1001",
      "1002",
      "1003",
      "1004",
      "1005",
      "1006",
      "1007",
      "1008",
    ]);
    expect(ids("staging")).toEqual([
      "2001",
      "2002",
      "2003",
      "2004",
      "2005",
      "2006",
      "2007",
      "2008",
    ]);
  });

  it("keeps the D1 and KV ids Cloudflare gave our names, in our instance's state file", () => {
    expect(instanceStateFile()).toBe("instance-state/remy-id.ubuntusoftware.net.json");
    expect(readInstanceState().cloudflareIds.production).toEqual({
      database: "856ec34a-9158-4257-95f7-02fa29c0f4ec",
      kv: "a44d1eece0254be699723283723b8245",
    });
  });
});

describe("another instance derives every name from its own settings", () => {
  it("names its secrets store and the place each target's secrets live in it", () => {
    expect(secretsStoreFacts(ACME_STAGING, "env", null)).toEqual({
      kind: "env",
      label: "the env store",
      place: ".remy-id/staging.env",
    });
    expect(secretsStoreFacts(ACME_STAGING, "sigillo", "https://secrets.example.com")).toEqual({
      kind: "sigillo",
      label: "Sigillo",
      place: "acme-id/staging",
    });
    expect(secretsStoreFacts(ACME_STAGING, "fnox", null)).toEqual({
      kind: "fnox",
      label: "NodeWarden (through fnox)",
      place: "Projects/acme-id-staging",
    });
  });

  it("connects Claude Code under fnox only on a fnox instance", () => {
    const bare =
      "claude mcp add --transport http --client-id remy-id-mcp --client-secret --callback-port 33418 acme-id-staging https://acme-id-staging.id.example.com/api/mcp";
    expect(claudeCodeCommand(ACME_STAGING, "env")).toBe(bare);
    expect(claudeCodeCommand(ACME_STAGING, "sigillo")).toBe(bare);
    expect(claudeCodeCommand(ACME_STAGING, "fnox")).toBe(`fnox -P staging exec -- ${bare}`);
  });

  it("another domain in a parent zone, its own service, workers.dev subdomain and sender", () => {
    expect(ACME_PRODUCTION).toEqual({
      name: "production",
      isDefault: true,
      protected: true,
      worker: "acme-id",
      host: "acme-id.id.example.com",
      zone: "example.com",
      workersDev: "acme-id.acme.workers.dev",
      database: { name: "acme-id-db" },
      kvTitle: "acme-id-kv",
      isrCacheTitle: "acme-id-isr-cache",
      queues: ["acme-id-notices", "acme-id-provider-revocations", "acme-id-sign-in-codes"],
      rateLimitNamespaceOffset: 683_400_000,
      dataset: "acme_id_auth",
      sender: "Acme ID <acme-id@acme-id.id.example.com>",
      vaultFolder: "Projects/acme-id",
      fnoxProfile: "default",
      secrets: { project: "acme-id", environment: "production" },
    });
    expect(ACME_STAGING).toMatchObject({
      worker: "acme-id-staging",
      host: "acme-id-staging.id.example.com",
      database: { name: "acme-id-staging-db" },
      rateLimitNamespaceOffset: 683_401_000,
      dataset: "acme_id_auth_staging",
      protected: false,
    });
    expect(instanceStateFile(ACME)).toBe("instance-state/acme-id.id.example.com.json");
    expect(JSON.stringify([ACME_PRODUCTION, ACME_STAGING])).not.toMatch(
      /ubuntusoftware|gedw99|remy/,
    );
  });

  it("the default environment is the first, whatever its name; protected is its own setting", () => {
    expect(ODD_LIVE).toMatchObject({
      name: "live",
      isDefault: true,
      protected: true,
      worker: "odd",
      host: "odd.odd.test",
      zone: "odd.test",
      workersDev: null,
      dataset: "odd_auth",
      sender: "odd <odd@odd.odd.test>",
      fnoxProfile: "default",
    });
    expect(ODD_PRODUCTION).toMatchObject({
      name: "production",
      isDefault: false,
      protected: false,
      worker: "odd-production",
      fnoxProfile: "production",
      rateLimitNamespaceOffset: 131_401_000,
    });
    expect(ODD).toMatchObject({ secretsOrigin: null, privacyUrl: null, workersDevSubdomain: null });
  });
});

describe("the settings file is checked", () => {
  const base = {
    service: "acme-id",
    domain: "example.com",
    environments: [{ name: "production", protected: true }],
  };

  it("takes a minimal one, filling in the defaults", () => {
    expect(parseInstance(base)).toEqual({
      ...base,
      zone: "example.com",
      workersDevSubdomain: null,
      secretsOrigin: null,
      privacyUrl: null,
      senderName: "acme-id",
      // A stranger's instance keeps its secrets in the env store unless it names another.
      secretsStore: "env",
      rateLimitOffset: 1_989_700_000,
    });
  });

  it("gives each instance its own rate-limit block, so instances on one account never share counts", () => {
    // The hash is fixed: these are the blocks instances already count in.
    expect(derivedRateLimitOffset("acme-id", "id.example.com")).toBe(683_400_000);
    expect(derivedRateLimitOffset("odd", "odd.test")).toBe(131_400_000);
    expect(derivedRateLimitOffset("remy-id", "example.com")).toBe(1_443_200_000);
    // Another instance on our domain lands outside our pinned block, with every id below 2^31.
    const other = derivedRateLimitOffset("selfhost-check", "ubuntusoftware.net");
    expect(other).not.toBe(0);
    expect(other % RATE_LIMIT_BLOCK).toBe(0);
    expect(other + 99 * 1000 + 1007).toBeLessThan(2 ** 31);
    // Pinned in the file, it wins; a value off the block grid is refused.
    expect(parseInstance({ ...base, rateLimitOffset: 0 }).rateLimitOffset).toBe(0);
    expect(problem({ ...base, rateLimitOffset: 1234 })).toContain("rateLimitOffset");
    expect(problem({ ...base, rateLimitOffset: -100_000 })).toContain("rateLimitOffset");
    expect(
      problem({
        ...base,
        environments: Array.from({ length: 100 }, (_, i) => ({ name: `e${i}`, protected: false })),
      }),
    ).toContain("environments");
  });

  it("refuses what would make a broken or ambiguous instance, naming the field", () => {
    expect(problem({ ...base, secrets: { store: "bitwarden" } })).toContain("secrets");
    expect(problem({ ...base, secrets: { store: "sigillo" } })).toContain("secretsOrigin");
    expect(problem({ ...base, zone: "other.com" })).toContain("zone");
    expect(problem({ ...base, domain: "Example.COM" })).toContain("domain");
    expect(problem({ ...base, service: "Acme ID" })).toContain("service");
    expect(problem({ ...base, environments: [] })).toContain("environments");
    expect(
      problem({
        ...base,
        environments: [
          { name: "production", protected: true },
          { name: "production", protected: false },
        ],
      }),
    ).toContain("listed twice");
    expect(
      problem({
        ...base,
        environments: [
          { name: "production", protected: true },
          { name: "default", protected: false },
        ],
      }),
    ).toContain("fnox profile");
    expect(problem({ ...base, environments: [{ name: "production" }] })).toContain("protected");
    expect(
      problem({
        ...base,
        service: "a".repeat(40),
        environments: [
          { name: "production", protected: true },
          { name: "staging", protected: false },
        ],
      }),
    ).toContain("longer than");
    expect(problem({ ...base, privacyUrl: "http://example.com/privacy" })).toContain("https");
    expect(problem({ ...base, senderName: "Acme <ID>" })).toContain("senderName");
    expect(problem({ ...base, extra: true })).toContain("extra");
  });
});

describe("a Worker's instance (src/lib/worker-site.ts workerInstance)", () => {
  it("is the compiled-in one without WORKER_INSTANCE_VAR, else the var's, checked", () => {
    expect(workerInstance({})).toBe(INSTANCE);
    const acme = JSON.stringify({
      service: ACME.service,
      domain: ACME.domain,
      zone: ACME.zone,
      environments: ACME.environments,
    });
    expect(workerInstance({ [WORKER_INSTANCE_VAR]: acme }).domain).toBe(ACME.domain);
    expect(() => workerInstance({ [WORKER_INSTANCE_VAR]: "{not json" })).toThrow(/not JSON/);
    expect(() => workerInstance({ [WORKER_INSTANCE_VAR]: '{"domain":1}' })).toThrow(
      /REMY_ID_INSTANCE_JSON is not a valid Remy ID instance/,
    );
  });
});

describe("no code names our deployment", () => {
  // Opaque namespace names on the shared surface (AGENTS.md): apps compare them as strings, so
  // they stay as they are on every instance. They are names, not addresses.
  const NAMESPACES = new Set(["src/lib/grant-types.ts", "src/lib/security-event-types.ts"]);

  it("our domain and workers.dev subdomain live only in remy-id.instance.json", () => {
    for (const file of [...codeFiles("src"), ...codeFiles("cli"), "void.config.ts"]) {
      if (NAMESPACES.has(file)) {
        continue;
      }
      const code = readFileSync(join(ROOT, file), "utf8")
        .split("\n")
        .filter((line) => !/^\s*(\/\/|\*|\/\*\*)/.test(line))
        .join("\n");
      expect(code, file).not.toMatch(/ubuntusoftware\.net|gedw99/);
    }
  });
});
