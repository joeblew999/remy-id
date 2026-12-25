// The unity rule (AGENTS.md, first Core Rule; plans/scopes.md): every capability is one oRPC
// procedure with one access rule and one catalog row; pages and the CLI call it through the typed
// client (src/lib/rpc-client.ts) and MCP tools are generated from it. Only protocol endpoints sit
// outside the contract.
//
// The allow-lists below are RATCHETS. Each lists today's exceptions and the test compares it to
// what the code really does, so it fails both when a NEW exception appears (route it through the
// contract instead) and when a listed one is GONE (delete the entry). The lists only shrink.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { getMcpToolMeta } from "@orpc/mcp";
import { getAccessRule } from "../src/contract/access";
import { ADMIN_CAPABILITIES, ALL_CAPABILITIES, SELF_CAPABILITIES } from "../src/lib/admin-catalog";
import { capabilityAccess } from "../src/lib/capability-access";
import { REST_FACE, restDoor } from "../src/lib/rest-face-spec";
import { contractProcedures } from "../src/lib/mcp-tools";
import {
  ADMIN_SCOPES,
  ALL_SCOPES,
  BEARER_SCOPES,
  DEFAULT_CONNECTOR_SCOPES,
  OIDC_SCOPES,
  OPT_IN_CONNECTOR_SCOPES,
  SCOPES,
  SELF_SCOPES,
  annotationsFor,
  consentFor,
  isBearerScope,
} from "../src/lib/scopes";

const ROOT = new URL("../", import.meta.url);
const RATCHET =
  "Ratchet allow-list out of date: route a new exception through the oRPC contract, or delete an entry that no longer occurs (tests/unity.test.ts).";

/** Files under `dir` (repo-relative, forward slashes) whose name matches `ext`, sorted. */
function filesUnder(dir: string, ext: RegExp): Array<string> {
  return readdirSync(new URL(`${dir}/`, ROOT), { recursive: true, encoding: "utf8" })
    .map((name) => `${dir}/${name.replaceAll("\\", "/")}`)
    .filter((file) => ext.test(file))
    .sort();
}

function read(file: string): string {
  return readFileSync(new URL(file, ROOT), "utf8");
}

/** Source without full-line comments, so prose that names a path or call doesn't count. */
function code(file: string): string {
  return read(file)
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

/** Sorted, de-duplicated `file → finding` pairs for every match of `pattern` in `files`. */
function findings(
  files: ReadonlyArray<string>,
  pattern: RegExp,
  pick: (match: RegExpMatchArray) => string = (match) => match[0],
): Array<string> {
  const out = new Set<string>();
  for (const file of files) {
    for (const match of code(file).matchAll(pattern)) {
      out.add(`${file} → ${pick(match)}`);
    }
  }
  return [...out].sort();
}

const TS = /\.tsx?$/;

// ---------------------------------------------------------------------------------------------
// Route files: protocol endpoints only (plus the one-line REST face route, POST /api/clients)
// ---------------------------------------------------------------------------------------------

/** Endpoints that are protocol, not capabilities: they stay outside the contract. */
const PROTOCOL_ROUTES = [
  "src/routes/.well-known/oauth-authorization-server.ts",
  "src/routes/.well-known/oauth-protected-resource.ts",
  "src/routes/.well-known/openid-configuration.ts",
  "src/routes/api/mcp.ts",
  "src/routes/api/rpc/[...path].ts",
  "src/routes/health.ts",
];

/** RATCHET: hand-written legacy REST routes (none left: the REST face serves them all). */
const HAND_WRITTEN_ROUTES: Array<string> = [];

/** A REST face route is one line: `export const { POST } = restFace("/api/clients");`. */
const FACE_ROUTE = /^export const \{[\w\s,]+\} = restFace\("\/api\/[\w-]+"\);$/;

function sorted(items: ReadonlyArray<string>): Array<string> {
  const copy = [...items];
  copy.sort();
  return copy;
}

function isFaceRoute(file: string): boolean {
  return FACE_ROUTE.test(
    code(file)
      .replaceAll(/^import .*$/gm, "")
      .trim(),
  );
}

describe("route files", () => {
  it("are protocol endpoints or REST face routes (ratchet: hand-written legacy routes)", () => {
    const routes = filesUnder("src/routes", TS);
    for (const file of PROTOCOL_ROUTES) {
      expect(routes, file).toContain(file);
    }
    const handWritten = routes.filter(
      (file) => !PROTOCOL_ROUTES.includes(file) && !isFaceRoute(file),
    );
    expect(handWritten, RATCHET).toEqual(HAND_WRITTEN_ROUTES);
  });

  it("leave POST /api/clients as the REST face's only entry (step 12 removed the rest; nothing new goes there)", () => {
    expect(REST_FACE.map(restDoor)).toEqual(["POST /api/clients"]);
  });

  it("serve exactly the REST_FACE entries: one file per path, exporting its methods", () => {
    const faceFiles = filesUnder("src/routes", TS).filter(isFaceRoute);
    const served = new Map<string, Array<string>>();
    for (const file of faceFiles) {
      const source = code(file);
      const path = /restFace\("([^"]+)"\)/.exec(source)?.[1] ?? "";
      expect(file, path).toBe(`src/routes${path}.ts`);
      const methods = /export const \{([\w\s,]+)\}/.exec(source)?.[1] ?? "";
      served.set(path, sorted(methods.split(",").map((m) => m.trim())));
    }
    const expected = new Map<string, Array<string>>();
    for (const entry of REST_FACE) {
      const methods = expected.get(entry.path) ?? [];
      expected.set(entry.path, sorted([...new Set([...methods, entry.method])]));
    }
    expect(Object.fromEntries(served)).toEqual(Object.fromEntries(expected));
  });

  it("REST_FACE names real procedures, and the catalog's rest column agrees with it", () => {
    const paths = new Set(contractProcedures().map((p) => p.path));
    for (const entry of REST_FACE) {
      expect(paths.has(entry.rpc), entry.rpc).toBe(true);
      const rows = ALL_CAPABILITIES.filter((c) => c.rpc === entry.rpc);
      expect(rows.length, entry.rpc).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.rest, row.id).toBe(restDoor(entry));
      }
    }
    for (const row of ALL_CAPABILITIES.filter((c) => c.rest !== null)) {
      expect(
        REST_FACE.some((e) => e.rpc === row.rpc && restDoor(e) === row.rest),
        row.id,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Pages and components: the typed oRPC client, never a private REST call
// ---------------------------------------------------------------------------------------------

const PAGE_FILES = [...filesUnder("src/pages", TS), ...filesUnder("src/components", TS)];

/** A quoted `/api/…` literal other than Better Auth (`/api/auth/…`) and the oRPC transport. */
const PAGE_API_LITERAL = /["'`](\/api\/(?!auth\/|rpc(?:\/|["'`]))[^"'`\s?]*)/g;

/** RATCHET: pages that still call a legacy REST route (none left: keep it that way). */
const PAGE_REST_CALLS: Array<string> = [];

/** Better Auth client calls that are protocol (signing in and out, OAuth consent). */
const PROTOCOL_AUTH_CALLS = new Set([
  "signIn.social",
  "signIn.emailOtp",
  "emailOtp.sendVerificationOtp",
  "signOut",
  "oauth2.consent",
  // Passkeys: the WebAuthn ceremonies (sign in with one, add one) are Better Auth's protocol;
  // listing, naming and removing them go through account.passkeys.*.
  "signIn.passkey",
  "passkey.addPasskey",
]);

/** RATCHET: Better Auth client calls that do account work the contract should own (none left). */
const NON_PROTOCOL_AUTH_CALLS: Array<string> = [];

describe("pages and components", () => {
  it("call no legacy REST route (ratchet)", () => {
    expect(
      findings(PAGE_FILES, PAGE_API_LITERAL, (m) => m[1]),
      RATCHET,
    ).toEqual(PAGE_REST_CALLS);
  });

  it("let /docs/try sign in as an outside app: the contract for its settings, then only what discovery names", () => {
    // Stricter than the rule above (which allows /api/auth/… literals for sign-in pages): the
    // try-it island names no Remy ID path at all, so it proves the sign-in works from discovery.
    const island = code("src/components/DocsTry.tsx");
    // Its one call into Remy ID's own API: public.docsTry, through the typed client.
    expect(island.match(/\brpc\.[\w.]+\(/g)).toEqual(["rpc.public.docsTry("]);
    // Everything else through the standard OAuth library, to the endpoints discovery names.
    expect(island).toContain('from "oauth4webapi"');
    expect(island).toMatch(/\bdiscoveryRequest\(/);
    expect(island).not.toMatch(/\bfetch\s*\(/);
    expect(island).not.toMatch(/["'`]\/(?:api|\.well-known|oauth2)\b/);
    expect(island).not.toMatch(/\bauthClient\b/);
  });

  it("use Better Auth's client only for sign-in, sign-out and consent (ratchet)", () => {
    const files = filesUnder("src", TS).filter(
      (file) => !file.startsWith("src/paraglide/") && file !== "src/lib/auth-client.ts",
    );
    const calls = findings(files, /\bauthClient\.([\w.]+)\(/g, (m) => m[1]);
    const other = calls.filter((entry) => !PROTOCOL_AUTH_CALLS.has(entry.split(" → ")[1]));
    expect(other, RATCHET).toEqual(NON_PROTOCOL_AUTH_CALLS);
    // No aliasing (`const { updateUser } = authClient`) that would hide a call from the check
    // above: apart from its import, every mention of authClient is a checked call.
    for (const file of files) {
      const source = code(file);
      const mentions = source.match(/\bauthClient\b/g)?.length ?? 0;
      const imported = /import \{[^}]*\bauthClient\b[^}]*\} from/.test(source) ? 1 : 0;
      const checked = source.match(/\bauthClient\.[\w.]+\(/g)?.length ?? 0;
      expect(mentions, file).toBe(imported + checked);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// CLI: the typed client (signed or with a session), never a legacy REST route
// ---------------------------------------------------------------------------------------------

/** cli/_lib.ts reads NodeWarden's own /api/config, not Remy ID's. */
const CLI_FILES = filesUnder("cli", TS).filter((file) => file !== "cli/_lib.ts");

/** RATCHET: CLI scripts that call a Remy ID legacy REST route or the raw rpc URL (none left). */
const CLI_REST_CALLS: Array<string> = [];

describe("CLI", () => {
  it("calls no legacy REST route and no raw rpc URL (ratchet)", () => {
    const pattern =
      /\/api\/(?:me|config|apps|grants|users|audit|keys|clients)\b|\/api\/rpc\/[\w/]+/g;
    expect(findings(CLI_FILES, pattern), RATCHET).toEqual(CLI_REST_CALLS);
  });
});

// ---------------------------------------------------------------------------------------------
// Procedures: one catalog row each
// ---------------------------------------------------------------------------------------------

describe("procedures", () => {
  it("each have a catalog row, and every row names a procedure", () => {
    const paths = contractProcedures().map((p) => p.path);
    const catalogued = new Set<string>(ALL_CAPABILITIES.map((c) => c.rpc));
    expect(paths.filter((path) => !catalogued.has(path))).toEqual([]);
    expect([...catalogued].filter((rpc) => !paths.includes(rpc))).toEqual([]);
    const ids = ALL_CAPABILITIES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("are admin rows when an admin scope decides (setup.status: its full view), else self rows", () => {
    for (const cap of ADMIN_CAPABILITIES) {
      const { rule } = capabilityAccess(cap);
      const scope = rule.kind === "scope" ? rule.scope : rule.fullView;
      expect(scope !== undefined && SCOPES[scope].holder === "admin", cap.id).toBe(true);
    }
    for (const cap of SELF_CAPABILITIES) {
      const { scope } = capabilityAccess(cap);
      expect(scope === null || SCOPES[scope].holder === "self", cap.id).toBe(true);
      expect(capabilityAccess(cap).mcp, cap.id).toBeNull();
    }
  });

  it("each declare an access rule (default deny: authorize refuses one without)", () => {
    const ruleless = contractProcedures()
      .filter(({ procedure }) => getAccessRule(procedure) === undefined)
      .map((p) => p.path);
    expect(ruleless).toEqual([]);
  });

  it("are MCP tools only when their scope may ride on a token, with hints from the scope", () => {
    for (const { path, procedure } of contractProcedures()) {
      const rule = getAccessRule(procedure);
      const tool = getMcpToolMeta(procedure);
      if (!rule || !tool) {
        continue;
      }
      const scope = rule.kind === "scope" ? rule.scope : rule.fullView;
      expect(scope !== undefined && isBearerScope(scope), path).toBe(true);
      const kind = rule.kind === "scope" ? SCOPES[rule.scope].kind : "read";
      expect(tool.annotations, path).toEqual(annotationsFor(kind));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Scope vocabulary (src/lib/scopes.ts)
// ---------------------------------------------------------------------------------------------

describe("scope vocabulary", () => {
  it("splits into self and admin scopes, and never reuses an OIDC scope name", () => {
    expect([...SELF_SCOPES].sort()).toEqual(["account:read", "account:write"]);
    expect(ADMIN_SCOPES.length + SELF_SCOPES.length).toBe(ALL_SCOPES.length);
    const oidc: ReadonlyArray<string> = OIDC_SCOPES;
    for (const scope of ALL_SCOPES) {
      expect(oidc.includes(scope), scope).toBe(false);
      // An OAuth scope token: no spaces, area:verb.
      expect(scope, scope).toMatch(/^[a-z]+:[a-z]+$/);
    }
  });

  it("puts 10 scopes on tokens: 8 connector defaults (setup:remove included) + opt-in clients:delete and apps:remove", () => {
    expect([...DEFAULT_CONNECTOR_SCOPES].sort()).toEqual(
      [
        "apps:read",
        "audit:read",
        "clients:read",
        "keys:read",
        "setup:read",
        "setup:remove",
        "setup:write",
        "users:read",
      ].sort(),
    );
    expect([...OPT_IN_CONNECTOR_SCOPES]).toEqual(["clients:delete", "apps:remove"]);
    expect(BEARER_SCOPES).toHaveLength(10);
    for (const scope of SELF_SCOPES) {
      expect(SCOPES[scope].bearer, scope).toBe("never");
    }
  });

  it("gives consent words to exactly the scopes a token can carry", () => {
    for (const scope of ALL_SCOPES) {
      const info = SCOPES[scope];
      expect(info.consent !== null, scope).toBe(info.bearer !== "never");
    }
  });

  it("is where /consent gets its words: OIDC scopes, token scopes, else the name", () => {
    for (const scope of OIDC_SCOPES) {
      expect(consentFor(scope).title, scope).not.toBe(scope);
    }
    for (const scope of BEARER_SCOPES) {
      expect(consentFor(scope), scope).toEqual(SCOPES[scope].consent);
    }
    expect(consentFor("weird:scope").title).toBe("weird:scope");
    // The page keeps no words of its own.
    expect(readFileSync(new URL("src/pages/consent.tsx", ROOT), "utf8")).not.toMatch(/title: "/);
  });

  it("reproduces the MCP hints the tools always had", () => {
    expect(annotationsFor("read")).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(annotationsFor("write")).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(annotationsFor("destructive")).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });
});
