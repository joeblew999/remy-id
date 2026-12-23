// CLI ↔ Web ↔ MCP alignment invariants for admin capabilities (plans/alignment.md).
// src/lib/admin-catalog.ts is the source of truth; these tests fail as soon as the contract, the MCP
// tool list, the CLI command table, package.json or the admin auth guard drift away from it.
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
import { isAdminError } from "../src/lib/admin";
import type { D1DatabaseLike } from "../src/lib/admin";
import {
  ADMIN_AREAS,
  ADMIN_CAPABILITIES,
  ADMIN_MCP_TOOLS,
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
import { registerClient } from "../src/lib/clients";
import { serializeKeys } from "../src/lib/keys";
import {
  MCP_TOOL_NAMES,
  MCP_WRITE_TOOLS,
  MCP_WRITE_TOOL_RULES,
  contractProcedures,
  isExposedMcpTool,
  isReadOnlyMcpTool,
} from "../src/lib/mcp-tools";
import { rpcAccessProblem, rpcErrorMessage } from "../src/lib/rpc-errors";

const ADMIN = "admin@remy-id.test";
const META = { ip: null, country: null, userAgent: null };

/** A D1 stand-in that fails the test if domain code touches the database. */
const NO_DB: D1DatabaseLike = {
  prepare() {
    throw new Error("database must not be used");
  },
};

type SampleInput = Readonly<Record<string, string | ReadonlyArray<string>>>;

/** Valid input for every admin procedure, so auth (not validation) is what gets exercised. */
const SAMPLE_INPUT: Record<string, SampleInput> = {
  "clients.list": {},
  "clients.register": { name: "x", redirectUris: ["https://x.example.test/cb"] },
  "clients.update": { clientId: "x" },
  "users.list": {},
  "users.revokeSessions": { userId: "u" },
  "audit.list": {},
  "audit.prune": {},
  "keys.list": {},
  "keys.retire": { keyId: "k" },
  "keys.prune": {},
  "setup.remove": { id: "mcp" },
  "setup.restore": { id: "email-otp" },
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

const adminPaths = contractProcedures()
  .map((p) => p.path)
  .filter((path) => path !== "setup.status");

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
    const contractPaths = new Set(contractProcedures().map((p) => p.path));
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

describe("MCP exposes only read-only tools plus the allow-listed write tools, matching the catalog", () => {
  it("tags exactly the read-only capabilities (and MCP_WRITE_TOOLS) as MCP tools, with the catalog's names", () => {
    const byPath = new Map(contractProcedures().map((p) => [p.path, p.procedure]));
    for (const cap of ADMIN_CAPABILITIES) {
      const procedure = byPath.get(cap.rpc);
      expect(procedure, cap.rpc).toBeDefined();
      if (!procedure) {
        continue;
      }
      expect(isReadOnlyMcpTool(procedure), cap.id).toBe(cap.readOnly);
      const writeTool = cap.mcp !== null && MCP_WRITE_TOOLS.includes(cap.mcp);
      expect(cap.mcp !== null, cap.id).toBe(cap.readOnly || writeTool);
      expect(isExposedMcpTool(procedure), cap.id).toBe(cap.mcp !== null);
    }
    expect([...MCP_TOOL_NAMES].sort()).toEqual([...ADMIN_MCP_TOOLS].sort());
  });

  it("registers only the read-only and allow-listed write tools on a real MCP server (filter used by /api/mcp)", async () => {
    const context = { userEmail: ADMIN, env: {} };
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

describe("admin procedures enforce the same ADMIN_EMAILS guard as REST", () => {
  it("has a sample input for every admin procedure", () => {
    expect(Object.keys(SAMPLE_INPUT).sort()).toEqual([...adminPaths].sort());
  });

  it("rejects anonymous callers (UNAUTHORIZED) and non-admins (FORBIDDEN)", async () => {
    for (const path of adminPaths) {
      const procedure = routerProcedure(path);
      const input = SAMPLE_INPUT[path];
      await expect(
        call(procedure, input, { context: { userEmail: null, env: { ADMIN_EMAILS: ADMIN } } }),
        path,
      ).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "Sign in required" });
      await expect(
        call(procedure, input, {
          context: { userEmail: "someone@example.test", env: { ADMIN_EMAILS: ADMIN } },
        }),
        path,
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Admin access required" });
      // Admin passes the guard and reaches the (missing) database.
      await expect(
        call(procedure, input, {
          context: { userEmail: ADMIN.toUpperCase(), env: { ADMIN_EMAILS: ADMIN } },
        }),
        path,
      ).rejects.toMatchObject({
        code: "INTERNAL_SERVER_ERROR",
        message: "Database binding unavailable",
      });
    }
  });

  it("rejects mutations from a foreign Origin, like the REST routes", async () => {
    const mutationPaths = new Set<string>(
      ADMIN_CAPABILITIES.filter((c) => !c.readOnly).map((c) => c.rpc),
    );
    for (const path of adminPaths) {
      const request = new Request(`http://localhost/api/rpc/${path.replace(".", "/")}`, {
        method: "POST",
        headers: { origin: "https://evil.example" },
      });
      const result = call(routerProcedure(path), SAMPLE_INPUT[path], {
        context: { userEmail: ADMIN, env: { ADMIN_EMAILS: ADMIN }, request },
      });
      await expect(result, path).rejects.toMatchObject(
        mutationPaths.has(path)
          ? { code: "FORBIDDEN", message: "Invalid origin" }
          : { code: "INTERNAL_SERVER_ERROR" },
      );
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
      const error: unknown = await registerClient(NO_DB, input, ADMIN, META).catch(
        (error_: unknown) => error_,
      );
      expect(isAdminError(error), message).toBe(true);
      expect(error).toMatchObject({ adminStatus: 400, message });
    }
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
