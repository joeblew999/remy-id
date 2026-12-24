// CLI ↔ Web ↔ MCP alignment invariants for admin capabilities (plans/alignment.md).
// src/lib/admin-catalog.ts is the source of truth; these tests fail as soon as the contract, the MCP
// tool list, the CLI command table, package.json or the admin auth guard drift away from it.
import { grantAccess } from "../src/app/rpc";
import { getAccessRule } from "../src/contract/access";
import type { AccessRule } from "../src/contract/access";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { McpRegistrar } from "@orpc/mcp";
import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { ADMIN_CLI_ACTIONS } from "../cli/admin-commands";
import { router } from "../src/app/router";
import {
  AuditCategorySchema,
  AuditOutcomeSchema,
  ClientSaveOutcomeSchema,
  ClientTypeSchema,
  KeyStatusSchema,
  RegisterClientInputSchema,
} from "../src/contract/admin";
import { ACCOUNT_CONTRACT_KEY } from "../src/contract/account";
import { isAdminError } from "../src/lib/admin";
import {
  ADMIN_AREAS,
  ADMIN_CAPABILITIES,
  AUDIT_CATEGORIES,
  AUDIT_CATEGORY_LABEL,
  AUDIT_OUTCOMES,
  AUDIT_OUTCOME_LABEL,
  CLIENT_ACCESS,
  CLIENT_ACCESS_LABEL,
  CLIENT_SAVE_OUTCOMES,
  CLIENT_SAVE_OUTCOME_LABEL,
  CLIENT_STATUSES,
  CLIENT_STATUS_LABEL,
  CLIENT_TYPES,
  CLIENT_TYPE_HINT,
  CLIENT_TYPE_LABEL,
  KEY_STATUSES,
  KEY_STATUS_LABEL,
  USER_ROLES,
  USER_ROLE_LABEL,
} from "../src/lib/admin-catalog";
import { capabilityAccess } from "../src/lib/capability-access";
import { registerClient } from "../src/lib/clients";
import { serializeKeys } from "../src/lib/keys";
import {
  MCP_TOOL_NAMES,
  MCP_WRITE_TOOLS,
  MCP_WRITE_TOOL_RULES,
  contractProcedures,
  isExposedMcpTool,
} from "../src/lib/mcp-tools";
import { rpcAccessProblem, rpcErrorMessage } from "../src/lib/rpc-errors";
import { asAnonymous, asSession } from "./_callers";
import { setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const META = { ip: null, country: null, userAgent: null };

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });

/**
 * Runs `fn` in its own request scope whose `DB` binding is the local D1 behind a recorder: `used`
 * lists every call domain code made on it (a statement, a batch, raw SQL, a session: Void's `db` and
 * primaryDb() open one on their first query), so a test can prove the database was never touched.
 * Every request scope reads its bindings from the test env (`fx.t.env`), so the recorder stands in
 * there for the one call. (Miniflare's binding is a proxy, so `vi.spyOn` on it sees nothing.)
 */
async function withWatchedDatabase<T>(
  fn: () => Promise<T>,
): Promise<{ outcome: T; used: Array<string> }> {
  const env = fx.t.env;
  const real = fx.db;
  const used: Array<string> = [];
  const db: D1Database = {
    prepare: (query) => {
      used.push("prepare");
      return real.prepare(query);
    },
    batch: (statements) => {
      used.push("batch");
      return real.batch(statements);
    },
    exec: (query) => {
      used.push("exec");
      return real.exec(query);
    },
    withSession: (constraintOrBookmark) => {
      used.push("withSession");
      return real.withSession(constraintOrBookmark);
    },
    dump: () => {
      used.push("dump");
      return real.dump();
    },
  };
  env.DB = db;
  try {
    return { outcome: await fx.run(fn), used };
  } finally {
    env.DB = real;
  }
}

type SampleInput = Readonly<Record<string, string | ReadonlyArray<string>>>;

/** Valid input for every admin procedure, so auth (not validation) is what gets exercised. */
const SAMPLE_INPUT: Record<string, SampleInput> = {
  "clients.list": {},
  "clients.register": { name: "x", redirectUris: ["https://x.example.test/cb"] },
  "clients.update": { clientId: "x" },
  "clients.delete": { clientId: "x" },
  "users.list": {},
  "users.revokeSessions": { userId: "u" },
  "users.disable": { userId: "u" },
  "users.enable": { userId: "u" },
  "users.delete": { userId: "u" },
  "users.merge": { keepUserId: "u", mergeUserId: "v" },
  "audit.list": {},
  "audit.prune": {},
  "audit.notices": {},
  "keys.list": {},
  "keys.retire": { keyId: "k" },
  "keys.prune": {},
  "setup.remove": { id: "mcp" },
  "setup.restore": { id: "email-otp" },
  "apps.list": {},
  "apps.check": { id: "remy-sport" },
  "apps.add": { id: "remy-sport", name: "Remy Sport" },
  "apps.update": { id: "remy-sport" },
  "apps.remove": { id: "remy-sport" },
};

type CallableProcedure = Parameters<typeof call>[0];

/** Router procedures by dotted path ("clients.list"), walked like contractProcedures(). */
function routerProcedures(node: unknown, path: Array<string> = []): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (typeof node !== "object" || node === null) {
    return out;
  }
  if ("~orpc" in node) {
    out.set(path.join("."), node);
    return out;
  }
  const entries: Array<[string, unknown]> = Object.entries(node);
  for (const [key, child] of entries) {
    for (const [childPath, procedure] of routerProcedures(child, [...path, key])) {
      out.set(childPath, procedure);
    }
  }
  return out;
}

const ROUTER_PROCEDURES = routerProcedures(router);

function routerProcedure(path: string): CallableProcedure {
  const procedure = ROUTER_PROCEDURES.get(path);
  if (!procedure) {
    throw new Error(`No router procedure at ${path}`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- walked from the typed router
  return procedure as CallableProcedure;
}

/**
 * Self-service /account procedures (src/contract/account.ts) and public ones (src/contract/public.ts)
 * are not admin capabilities, so they are outside the admin catalog and this guard.
 * tests/account-rpc.test.ts and tests/access.test.ts hold their rules.
 */
const isAccountPath = (path: string) =>
  [ACCOUNT_CONTRACT_KEY, "public"].includes(path.split(".")[0] ?? "");
const adminContractPaths = contractProcedures()
  .map((p) => p.path)
  .filter((path) => !isAccountPath(path));

const adminPaths = adminContractPaths.filter((path) => path !== "setup.status");

describe("admin catalog SSOT", () => {
  it("has unique area and capability ids, and every capability belongs to a known area", () => {
    const areaIds = ADMIN_AREAS.map((a) => a.id);
    expect(new Set(areaIds).size).toBe(areaIds.length);
    const capIds = ADMIN_CAPABILITIES.map((c) => c.id);
    expect(new Set(capIds).size).toBe(capIds.length);
    for (const cap of ADMIN_CAPABILITIES) {
      expect(areaIds).toContain(cap.area);
    }
  });

  it("maps onto exactly the procedures in the oRPC contract", () => {
    const catalogRpc = new Set<string>(ADMIN_CAPABILITIES.map((c) => c.rpc));
    const contractPaths = new Set(adminContractPaths);
    expect([...catalogRpc].sort()).toEqual([...contractPaths].sort());
  });

  it("has a label for every status word, matching the contract enums", () => {
    const pairs: Array<[ReadonlyArray<string>, Record<string, string>]> = [
      [CLIENT_TYPES, CLIENT_TYPE_LABEL],
      [CLIENT_TYPES, CLIENT_TYPE_HINT],
      [CLIENT_STATUSES, CLIENT_STATUS_LABEL],
      [CLIENT_ACCESS, CLIENT_ACCESS_LABEL],
      [CLIENT_SAVE_OUTCOMES, CLIENT_SAVE_OUTCOME_LABEL],
      [KEY_STATUSES, KEY_STATUS_LABEL],
      [AUDIT_CATEGORIES, AUDIT_CATEGORY_LABEL],
      [AUDIT_OUTCOMES, AUDIT_OUTCOME_LABEL],
      [USER_ROLES, USER_ROLE_LABEL],
    ];
    for (const [words, labels] of pairs) {
      expect(Object.keys(labels)).toEqual([...words]);
    }
    expect(ClientTypeSchema.options).toEqual([...CLIENT_TYPES]);
    expect(ClientSaveOutcomeSchema.options).toEqual([...CLIENT_SAVE_OUTCOMES]);
    expect(KeyStatusSchema.options).toEqual([...KEY_STATUSES]);
    expect(AuditCategorySchema.options).toEqual([...AUDIT_CATEGORIES]);
    expect(AuditOutcomeSchema.options).toEqual([...AUDIT_OUTCOMES]);
  });
});

/** Today's tools (plans/scopes.md): every read capability, plus the three write tools. */
const ADMIN_MCP_TOOLS = [
  "setup_status",
  "setup_remove",
  "setup_restore",
  "clients_list",
  "clients_delete",
  "users_list",
  "audit_list",
  "audit_notices",
  "keys_list",
  "apps_list",
  "apps_check",
  "apps_remove",
];

describe("MCP exposes only read-only tools plus the allow-listed write tools, matching the catalog", () => {
  it("derives the tools from the access rules: every read capability, and the write tools whose scope a token may carry", () => {
    const tools = new Set<string>();
    for (const cap of ADMIN_CAPABILITIES) {
      const access = capabilityAccess(cap);
      if (access.mcp) {
        tools.add(access.mcp);
      }
      // A read capability is always a tool; a write one only when listed (its scope rides on tokens).
      if (access.readOnly) {
        expect(access.mcp, cap.id).not.toBeNull();
      } else if (access.mcp) {
        expect(MCP_WRITE_TOOLS, cap.id).toContain(access.mcp);
      }
    }
    expect([...tools].sort()).toEqual([...ADMIN_MCP_TOOLS].sort());
    expect([...MCP_TOOL_NAMES].sort()).toEqual([...ADMIN_MCP_TOOLS].sort());
    expect(MCP_WRITE_TOOL_RULES).toEqual({
      setup_remove: { destructive: true },
      setup_restore: { destructive: false },
      clients_delete: { destructive: true },
      apps_remove: { destructive: true },
    });
  });

  it("registers only the read-only and allow-listed write tools on a real MCP server (filter used by /api/mcp)", async () => {
    const context = asSession(ADMIN, { ADMIN_EMAILS: ADMIN });
    const filtered = await new McpRegistrar(router, {
      filter: (procedure) => isExposedMcpTool(procedure),
    }).register(new McpServer({ name: "test", version: "0" }), { context });
    const tools = Object.entries(filtered.tools);
    expect(tools.map(([name]) => name).sort()).toEqual([...ADMIN_MCP_TOOLS].sort());
    for (const [name, tool] of tools) {
      // Write tools must say so, and whether they are destructive (MCP clients ask the person
      // first): setup_remove is, setup_restore isn't.
      const ok = MCP_WRITE_TOOLS.includes(name)
        ? tool.annotations?.destructiveHint === MCP_WRITE_TOOL_RULES[name]?.destructive &&
          tool.annotations?.readOnlyHint === false
        : tool.annotations?.readOnlyHint === true;
      expect(ok, name).toBe(true);
    }

    // Without the filter @orpc/mcp would publish every procedure, mutations included.
    const unfiltered = await new McpRegistrar(router).register(
      new McpServer({ name: "test", version: "0" }),
      { context },
    );
    expect(Object.keys(unfiltered.tools).length).toBeGreaterThan(tools.length);
    expect(Object.keys(unfiltered.tools)).toContain("clients_register");
  });
});

describe("Delete (D12) is a destructive MCP write tool; Disable/Enable stay off MCP", () => {
  it("publishes clients_delete with destructiveHint and a description agents can act on", async () => {
    const registered = await new McpRegistrar(router, {
      filter: (procedure) => isExposedMcpTool(procedure),
    }).register(new McpServer({ name: "test", version: "0" }), {
      context: asSession(ADMIN, { ADMIN_EMAILS: ADMIN }),
    });
    const tool = registered.tools.clients_delete;
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tool?.description).toContain("ALREADY DISABLED");
    expect(tool?.description).toContain("cannot disable or enable");
    expect(tool?.description).toContain("setup_remove");
    // clients.update carries Disable/Enable/Staff only/Rotate: never an MCP tool.
    expect(Object.keys(registered.tools)).not.toContain("clients_update");
    expect(Object.keys(registered.tools)).not.toContain("clients_register");
  });
});

describe("CLI command table matches the catalog", () => {
  it("dispatches every `bun run admin …` capability under its exact command", () => {
    const cliCaps = ADMIN_CAPABILITIES.filter((c) => c.cli.startsWith("bun run admin "));
    const expected = Object.fromEntries(
      cliCaps.map((c) => [c.cli.slice("bun run admin ".length), c.id]),
    );
    const actual = Object.fromEntries(
      Object.entries(ADMIN_CLI_ACTIONS).map(([key, command]) => [key, command.capability]),
    );
    expect(actual).toEqual(expected);
  });

  it("is reachable through package.json scripts", () => {
    const pkg: unknown = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    const scripts = new Map<string, unknown>();
    if (typeof pkg === "object" && pkg !== null && "scripts" in pkg) {
      const entries: Array<[string, unknown]> =
        typeof pkg.scripts === "object" && pkg.scripts !== null ? Object.entries(pkg.scripts) : [];
      for (const [name, command] of entries) {
        scripts.set(name, command);
      }
    }
    expect(scripts.get("admin")).toBe("bun cli/admin.ts");
    for (const cap of ADMIN_CAPABILITIES) {
      const script = cap.cli.split(" ")[2];
      expect(scripts.get(script), cap.cli).toBeTypeOf("string");
    }
  });
});

/** The procedure's access rule, as authorize reads it. */
function ruleOf(procedure: Parameters<typeof getAccessRule>[0]): AccessRule {
  const rule = getAccessRule(procedure);
  if (!rule) {
    throw new Error("procedure without an access rule");
  }
  return rule;
}

describe("admin procedures enforce the same ADMIN_EMAILS guard as REST", () => {
  it("has a sample input for every admin procedure", () => {
    expect(Object.keys(SAMPLE_INPUT).sort()).toEqual([...adminPaths].sort());
  });

  it("rejects anonymous callers (UNAUTHORIZED) and non-admins (FORBIDDEN)", async () => {
    for (const path of adminPaths) {
      const procedure = routerProcedure(path);
      const input = SAMPLE_INPUT[path];
      await expect(
        call(procedure, input, { context: asAnonymous({ ADMIN_EMAILS: ADMIN }) }),
        path,
      ).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "Sign in required" });
      await expect(
        call(procedure, input, {
          context: asSession("someone@example.test", { ADMIN_EMAILS: ADMIN }),
        }),
        path,
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Admin access required" });
      // Admin passes the guard (asked of the access check itself, so no handler runs).
      const access = await grantAccess(
        asSession(ADMIN.toUpperCase(), { ADMIN_EMAILS: ADMIN }),
        ruleOf(procedure),
      );
      expect(access.admin?.email, path).toBe(ADMIN);
    }
  });

  it("rejects mutations from a foreign Origin, like the REST routes", async () => {
    const mutationPaths = new Set<string>(
      ADMIN_CAPABILITIES.filter((c) => !capabilityAccess(c).readOnly).map((c) => c.rpc),
    );
    for (const path of adminPaths) {
      const request = new Request(`http://localhost/api/rpc/${path.replace(".", "/")}`, {
        method: "POST",
        headers: { origin: "https://evil.example" },
      });
      const result = grantAccess(
        asSession(ADMIN, { ADMIN_EMAILS: ADMIN }, { request }),
        ruleOf(routerProcedure(path)),
      );
      if (mutationPaths.has(path)) {
        await expect(result, path).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "Invalid origin",
        });
      } else {
        await expect(result, path).resolves.toMatchObject({ admin: { email: ADMIN } });
      }
    }
  });
});

describe("shared domain logic (one implementation for REST, Web, CLI)", () => {
  it("validates client registrations before touching the database", async () => {
    const cases: Array<[SampleInput, string]> = [
      [
        { name: "S", applicationType: "service" },
        "Service clients must declare at least one narrow scope.",
      ],
      [{ name: "W" }, "At least one redirect URI is required."],
      [
        { name: "N", applicationType: "native", redirectUris: ["http://evil.example/cb"] },
        "http:// redirect URIs are only allowed for localhost/127.0.0.1: http://evil.example/cb",
      ],
      [
        { name: "S", applicationType: "service", clientCredentialsScopes: ["openid"] },
        'User OIDC scope "openid" is not allowed on client_credentials clients.',
      ],
    ];
    for (const [raw, message] of cases) {
      const input = RegisterClientInputSchema.parse(raw);
      const { outcome: error, used } = await withWatchedDatabase(() =>
        registerClient(input, ADMIN, META).catch((error_: unknown) => error_),
      );
      expect(isAdminError(error), message).toBe(true);
      expect(error).toMatchObject({ adminStatus: 400, message });
      expect(used, `${message}: database used`).toEqual([]);
    }
    // The recorder sees Void's `db`: a valid registration touches it.
    const valid = RegisterClientInputSchema.parse({
      name: "W",
      redirectUris: ["https://w.test/cb"],
    });
    const control = await withWatchedDatabase(() => registerClient(valid, ADMIN, META));
    expect(control.outcome.outcome).toBe("created");
    expect(control.used).not.toEqual([]);
  });

  it("labels keys active/retiring/expired the same way everywhere", () => {
    const now = 1_000_000;
    const keys = serializeKeys(
      [
        { id: "old", alg: null, crv: null, createdAt: 1, expiresAt: now - 1 },
        { id: "mid", alg: "EdDSA", crv: "Ed25519", createdAt: 2, expiresAt: now + 10 },
        { id: "new", alg: "EdDSA", crv: "Ed25519", createdAt: 3, expiresAt: null },
      ],
      now,
    );
    expect(keys.map((k) => [k.id, k.status])).toEqual([
      ["new", "active"],
      ["mid", "retiring"],
      ["old", "expired"],
    ]);
    expect(keys[2].alg).toBe("EdDSA");
  });

  it("maps oRPC errors to the same access states and messages on Web and CLI", () => {
    expect(rpcAccessProblem({ code: "UNAUTHORIZED" })).toBe("signed_out");
    expect(rpcAccessProblem({ code: "FORBIDDEN" })).toBe("forbidden");
    expect(rpcAccessProblem({ code: "NOT_FOUND" })).toBeNull();
    expect(rpcErrorMessage({ message: "Client not found: x" })).toBe("Client not found: x");
    expect(
      rpcErrorMessage({
        message: "Input validation failed",
        data: { issues: [{ message: "Too small" }] },
      }),
    ).toBe("Input validation failed: Too small");
    expect(rpcErrorMessage(null, "fallback")).toBe("fallback");
  });
});
