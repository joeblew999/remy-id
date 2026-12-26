// Paging is a contract rule (server/contract/paging.ts), the same for Web, CLI, MCP and the REST face:
// nobody, an MCP tool least of all, may pull a whole table in one call. This walks the contract and
// fails on any list procedure (named `*.list`, or a read that answers a list of records) that doesn't
// take PageInputSchema and answer pageOf(item), unless BOUNDED says why that list stays small. A
// paged list's MCP tool tells the model to follow nextCursor instead of raising `limit`.
import { getMcpToolMeta } from "@orpc/mcp";
import { describe, expect, it } from "vite-plus/test";
import { getAccessRule } from "../server/contract/access";
import { NextCursorSchema, PAGED_TOOL_NOTE, PageInputSchema } from "../server/contract/paging";
import { contractProcedures, mcpToolAccess } from "../server/lib/admin/mcp-tools";
import { PAGE_MAX_LIMIT } from "../server/lib/shared/paging";
import { scopeInfo } from "../server/lib/admin/scopes";

/** Lists that stay small whatever the number of people, each with why. Keep it short. */
const BOUNDED: Readonly<Record<string, string>> = {
  "account.apps": "the launcher: the enabled web apps staff registered (a handful)",
  "account.grants.list": "one person's consents: one per app they use",
  "account.sessions.list": "one person's unexpired sessions: one per signed-in device",
  "account.methods.list": "one person's sign-in methods: one per provider (Google, Apple)",
  "account.passkeys.list":
    "one person's passkeys: at most PASSKEY_LIMIT (20) each, read capped at PASSKEYS_READ_MAX",
  "account.export":
    "one person's own data in one file: their methods and consents, sessions and activity capped (EXPORT_LIMITS) and marked when cut",
  "apps.list": "Remy apps: one per Remy product, added by staff",
  "apps.check": "one app's fixed list of checks",
  "audit.health": "the fixed list of health checks (server/lib/health-spec.ts HEALTH_CHECK_IDS)",
  "keys.list": "signing keys: the one signing plus the few retiring until they expire",
  "setup.status": "the fixed setup checklist and its two providers",
};

type Procedure = ReturnType<typeof contractProcedures>[number]["procedure"];

/** A zod schema's definition (`def`), read without instanceof. */
function defOf(schema: object | null): object | null {
  return schema && "def" in schema && typeof schema.def === "object" ? schema.def : null;
}

/** A zod schema's kind ("object", "array", "optional"…). */
function kindOf(schema: object | null): string {
  const def = defOf(schema);
  return def && "type" in def && typeof def.type === "string" ? def.type : "unknown";
}

/** The schema under optional / nullable / default wrappers. */
function unwrap(schema: object | null): object | null {
  if (!["optional", "nullable", "default", "readonly"].includes(kindOf(schema))) {
    return schema;
  }
  const def = defOf(schema);
  return unwrap(
    def && "innerType" in def && typeof def.innerType === "object" ? def.innerType : null,
  );
}

/** An object schema's fields by name (none for anything else). */
function shapeOf(schema: object | null): ReadonlyMap<string, object> {
  const inner = unwrap(schema);
  const shape =
    inner && kindOf(inner) === "object" && "shape" in inner && typeof inner.shape === "object"
      ? inner.shape
      : null;
  const members = Object.entries(shape ?? {}).flatMap(([name, member]: [string, unknown]) =>
    typeof member === "object" && member !== null ? [[name, member] as const] : [],
  );
  return new Map(members);
}

function isRecordArray(schema: object | null | undefined): boolean {
  const inner = unwrap(schema ?? null);
  const def = defOf(inner);
  const element = def && "element" in def && typeof def.element === "object" ? def.element : null;
  return kindOf(inner) === "array" && kindOf(unwrap(element)) === "object";
}

function lastSchema(list: ReadonlyArray<unknown> | undefined): object | null {
  const schema = list?.at(-1);
  return typeof schema === "object" && schema !== null ? schema : null;
}

/** The procedure's input and output schemas (oRPC 2 keeps each as a list; ours have one). */
function schemas(procedure: Procedure): { input: object | null; output: object | null } {
  return {
    input: lastSchema(procedure["~orpc"].inputSchemas),
    output: lastSchema(procedure["~orpc"].outputSchemas),
  };
}

/** Anyone may call it, or its scope only reads. */
function isRead(procedure: Procedure): boolean {
  const rule = getAccessRule(procedure);
  return (
    rule?.kind === "anonymous" || (rule?.kind === "scope" && scopeInfo(rule.scope).kind === "read")
  );
}

/** A list: named `list`, or a read whose answer holds a list of records. */
function isList(path: string, procedure: Procedure): boolean {
  const output = shapeOf(schemas(procedure).output);
  return (
    path.split(".").at(-1) === "list" ||
    (isRead(procedure) && [...output.values()].some(isRecordArray))
  );
}

function isPaged(procedure: Procedure): boolean {
  const { input, output } = schemas(procedure);
  const inShape = shapeOf(input);
  const outShape = shapeOf(output);
  return (
    inShape.get("cursor") === PageInputSchema.shape.cursor &&
    inShape.get("limit") === PageInputSchema.shape.limit &&
    isRecordArray(outShape.get("items")) &&
    outShape.get("nextCursor") === NextCursorSchema
  );
}

const PROCEDURES = contractProcedures();
const LISTS = PROCEDURES.filter(({ path, procedure }) => isList(path, procedure));

describe("paging is a contract rule", () => {
  it("finds the lists that can grow (users, audit, notices, clients, registration credentials, sign-ins, staff) and they are paged", () => {
    const paged = LISTS.filter(({ procedure }) => isPaged(procedure)).map(({ path }) => path);
    expect(paged.sort()).toEqual([
      "account.signIns.list",
      "audit.list",
      "audit.notices",
      "clients.credentials.list",
      "clients.list",
      "users.list",
      "users.staff.list",
    ]);
  });

  it("pages every list procedure, unless BOUNDED says why it stays small", () => {
    const unpaged = LISTS.filter(
      ({ path, procedure }) => !isPaged(procedure) && !Object.hasOwn(BOUNDED, path),
    ).map(({ path }) => path);
    expect(unpaged, "list procedures without PageInputSchema / pageOf()").toEqual([]);
  });

  it("keeps BOUNDED to real, unpaged lists (no stale entries)", () => {
    const lists = new Map(LISTS.map(({ path, procedure }) => [path, procedure]));
    for (const path of Object.keys(BOUNDED)) {
      const procedure = lists.get(path);
      expect(procedure, `${path} is not a list procedure`).toBeDefined();
      expect(procedure && isPaged(procedure), `${path} is paged: drop it from BOUNDED`).toBe(false);
    }
  });

  it("tells the model to follow nextCursor, not raise limit, on every paged MCP tool", () => {
    for (const { path, procedure } of LISTS.filter((list) => isPaged(list.procedure))) {
      if (mcpToolAccess(procedure)) {
        expect(getMcpToolMeta(procedure)?.description ?? "", path).toContain(PAGED_TOOL_NOTE);
      }
    }
  });

  it("caps the page size for every paged list at PAGE_MAX_LIMIT", () => {
    expect(PageInputSchema.safeParse({ limit: PAGE_MAX_LIMIT }).success).toBe(true);
    expect(PageInputSchema.safeParse({ limit: PAGE_MAX_LIMIT + 1 }).success).toBe(false);
    expect(PageInputSchema.parse({})).toEqual({ limit: 50 });
  });
});
