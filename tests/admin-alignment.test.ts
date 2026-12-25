// CLI ↔ Web ↔ MCP alignment invariants for admin capabilities (plans/alignment.md).
// src/lib/admin-catalog.ts is the source of truth; these tests fail as soon as the contract enums,
// the MCP tool list, the CLI command table or package.json drift away from it. Catalog rows per
// procedure: tests/unity.test.ts; who may call what: tests/access.test.ts; tools on /api/mcp:
// tests/mcp-scopes.test.ts.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { ADMIN_CLI_ACTIONS } from "../cli/admin-commands";
import {
  AuditCategorySchema,
  AuditOutcomeSchema,
  ClientSaveOutcomeSchema,
  ClientTypeSchema,
  KeyStatusSchema,
  RegisterClientInputSchema,
} from "../src/contract/admin";
import { isAdminError } from "../src/lib/admin";
import {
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
import { MCP_TOOL_NAMES, MCP_WRITE_TOOLS, MCP_WRITE_TOOL_RULES } from "../src/lib/mcp-tools";
import { rpcAccessProblem, rpcErrorMessage } from "../src/lib/rpc-errors";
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

describe("admin catalog SSOT", () => {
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
  "clients_credentials_list",
  "clients_delete",
  "users_list",
  "users_staff_list",
  "audit_list",
  "audit_notices",
  "audit_health",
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
    // Through the target runner (cli/target.ts), like every script that reaches a target.
    expect(scripts.get("admin")).toBe("bun cli/target.ts bun cli/admin.ts");
    for (const cap of ADMIN_CAPABILITIES) {
      const script = cap.cli.split(" ")[2];
      expect(scripts.get(script), cap.cli).toBeTypeOf("string");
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
