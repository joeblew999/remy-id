// The legacy REST routes other Remy apps and old scripts call (plans/scopes.md "REST face"). Their
// answers are pinned in tests/goldens/rest-face.json, recorded from the hand-written handlers the
// face replaced (2026-12-23), and every scenario below must still give the same status and body,
// except the few listed in INTENDED_CHANGES. Re-record only on purpose, after checking the diff:
//   REST_FACE_RECORD=1 bunx vp test run tests/rest-face.test.ts
// The scenarios run in order against one database (Void's local D1, tests/_env.ts), each request in
// its own request scope as the Worker runs it, so later answers (the audit log, the user list) also
// prove the earlier writes did the same thing.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { serveRest } from "../src/app/rest-face";
import { registerClient } from "../src/lib/clients";
import { exec, setupTestEnv } from "./_env";
import type { TestWorkerEnv } from "./_env";

interface FakeSession {
  user: { id: string; email: string; name: string; emailVerified: boolean };
  session: { id: string };
}

const current: { session: FakeSession | null } = { session: null };

vi.mock("void/auth", () => ({ getSession: () => current.session }));

const GOLDEN = new URL("./goldens/rest-face.json", import.meta.url);
const SECRET = "golden-test-secret";
const ORIGIN = "http://localhost";
const ADMIN = "admin@remy-id.test";
const RECORD = Boolean(process.env.REST_FACE_RECORD);

const fx = setupTestEnv({
  ADMIN_EMAILS: ADMIN,
  GOOGLE_CLIENT_ID: "google-id",
  GOOGLE_CLIENT_SECRET: "google-secret",
});

type Who = "anon" | "member" | "admin";
type Route = "clients" | "users" | "audit" | "keys" | "apps" | "grants" | "me" | "config";
type Method = "GET" | "POST" | "PATCH" | "DELETE";

interface Scenario {
  name: string;
  method: Method;
  route: Route;
  query?: string;
  who?: Who;
  /** A JSON value, or a raw string sent as is (bad JSON). */
  body?: unknown;
  origin?: "same" | "foreign" | "none";
  /** Legacy `${ts}.${rawBody}` signature on the request. */
  hmac?: "valid" | "wrong-secret" | "bad-encoding" | "clock-skew" | "ts-only";
  /** Run with BETTER_AUTH_SECRET unset. */
  noSecret?: boolean;
}

const WEB = { redirectUris: ["https://golden.example.test/cb"] };

const SCENARIOS: Array<Scenario> = [
  // OAuth clients
  { name: "clients GET anonymous", method: "GET", route: "clients" },
  { name: "clients GET member", method: "GET", route: "clients", who: "member" },
  { name: "clients GET admin", method: "GET", route: "clients", who: "admin" },
  {
    name: "clients POST admin from another site",
    method: "POST",
    route: "clients",
    who: "admin",
    origin: "foreign",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST anonymous",
    method: "POST",
    route: "clients",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST member",
    method: "POST",
    route: "clients",
    who: "member",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST admin bad JSON",
    method: "POST",
    route: "clients",
    who: "admin",
    body: "{",
  },
  {
    name: "clients POST admin bad payload",
    method: "POST",
    route: "clients",
    who: "admin",
    body: { name: "" },
  },
  {
    name: "clients POST admin creates",
    method: "POST",
    route: "clients",
    who: "admin",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST admin again (already exists)",
    method: "POST",
    route: "clients",
    who: "admin",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST admin rotate",
    method: "POST",
    route: "clients",
    who: "admin",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB, rotate: true },
  },
  {
    name: "clients POST HMAC creates",
    method: "POST",
    route: "clients",
    hmac: "valid",
    body: { clientId: "golden-cli", name: "Golden CLI", ...WEB },
  },
  {
    name: "clients POST HMAC wrong secret",
    method: "POST",
    route: "clients",
    hmac: "wrong-secret",
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC bad encoding",
    method: "POST",
    route: "clients",
    hmac: "bad-encoding",
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC clock skew",
    method: "POST",
    route: "clients",
    hmac: "clock-skew",
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC timestamp only",
    method: "POST",
    route: "clients",
    hmac: "ts-only",
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC without a secret on the Worker",
    method: "POST",
    route: "clients",
    hmac: "valid",
    noSecret: true,
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC bad payload",
    method: "POST",
    route: "clients",
    hmac: "valid",
    body: { name: "" },
  },
  {
    name: "clients POST HMAC bad JSON",
    method: "POST",
    route: "clients",
    hmac: "valid",
    body: "{",
  },
  {
    name: "clients POST HMAC from another site",
    method: "POST",
    route: "clients",
    hmac: "valid",
    origin: "foreign",
    body: { clientId: "golden-cli-2", name: "Golden CLI 2", ...WEB },
  },
  {
    name: "clients PATCH anonymous",
    method: "PATCH",
    route: "clients",
    body: { clientId: "golden-web", name: "Renamed" },
  },
  {
    name: "clients PATCH admin from another site",
    method: "PATCH",
    route: "clients",
    who: "admin",
    origin: "foreign",
    body: { clientId: "golden-web", name: "Renamed" },
  },
  {
    name: "clients PATCH admin bad JSON",
    method: "PATCH",
    route: "clients",
    who: "admin",
    body: "{",
  },
  {
    name: "clients PATCH admin bad payload",
    method: "PATCH",
    route: "clients",
    who: "admin",
    body: {},
  },
  {
    name: "clients PATCH admin renames",
    method: "PATCH",
    route: "clients",
    who: "admin",
    body: { clientId: "golden-web", name: "Golden Web 2" },
  },
  {
    name: "clients PATCH admin rotates",
    method: "PATCH",
    route: "clients",
    who: "admin",
    body: { clientId: "golden-web", rotate: true },
  },
  {
    name: "clients PATCH admin unknown client",
    method: "PATCH",
    route: "clients",
    who: "admin",
    body: { clientId: "nope", name: "x" },
  },
  {
    name: "clients PATCH HMAC (only register takes it)",
    method: "PATCH",
    route: "clients",
    hmac: "valid",
    body: { clientId: "golden-web", name: "Hacked" },
  },
  { name: "clients GET admin after changes", method: "GET", route: "clients", who: "admin" },

  // Users & sessions
  { name: "users GET anonymous", method: "GET", route: "users" },
  { name: "users GET member", method: "GET", route: "users", who: "member" },
  { name: "users GET admin", method: "GET", route: "users", who: "admin" },
  {
    name: "users GET admin search + limit",
    method: "GET",
    route: "users",
    who: "admin",
    query: "?q=member&limit=5",
  },
  {
    name: "users GET admin junk limit",
    method: "GET",
    route: "users",
    who: "admin",
    query: "?limit=abc",
  },
  {
    name: "users GET admin huge limit",
    method: "GET",
    route: "users",
    who: "admin",
    query: "?limit=9999",
  },
  {
    name: "users POST admin from another site",
    method: "POST",
    route: "users",
    who: "admin",
    origin: "foreign",
    body: { action: "revoke_sessions", userId: "u-member" },
  },
  { name: "users POST admin bad JSON", method: "POST", route: "users", who: "admin", body: "{" },
  {
    name: "users POST admin without action",
    method: "POST",
    route: "users",
    who: "admin",
    body: { userId: "u-member" },
  },
  {
    name: "users POST anonymous",
    method: "POST",
    route: "users",
    body: { action: "revoke_sessions", userId: "u-member" },
  },
  {
    name: "users POST member",
    method: "POST",
    route: "users",
    who: "member",
    body: { action: "revoke_sessions", userId: "u-member" },
  },
  {
    name: "users POST HMAC",
    method: "POST",
    route: "users",
    hmac: "valid",
    body: { action: "revoke_sessions", userId: "u-member" },
  },
  {
    name: "users POST admin unknown user",
    method: "POST",
    route: "users",
    who: "admin",
    body: { action: "revoke_sessions", userId: "nobody" },
  },
  {
    name: "users POST admin revokes",
    method: "POST",
    route: "users",
    who: "admin",
    body: { action: "revoke_sessions", userId: "u-member" },
  },

  // Signing keys
  { name: "keys GET anonymous", method: "GET", route: "keys" },
  { name: "keys GET member", method: "GET", route: "keys", who: "member" },
  { name: "keys GET admin", method: "GET", route: "keys", who: "admin" },
  {
    name: "keys POST admin from another site",
    method: "POST",
    route: "keys",
    who: "admin",
    origin: "foreign",
    body: { action: "prune" },
  },
  { name: "keys POST admin bad JSON", method: "POST", route: "keys", who: "admin", body: "{" },
  {
    name: "keys POST admin unknown action",
    method: "POST",
    route: "keys",
    who: "admin",
    body: { action: "bogus" },
  },
  {
    name: "keys POST member",
    method: "POST",
    route: "keys",
    who: "member",
    body: { action: "prune" },
  },
  {
    name: "keys POST admin retire unknown key",
    method: "POST",
    route: "keys",
    who: "admin",
    body: { action: "retire", keyId: "nope" },
  },
  {
    name: "keys POST admin retire",
    method: "POST",
    route: "keys",
    who: "admin",
    body: { action: "retire", keyId: "key-active" },
  },
  {
    name: "keys POST admin retire again",
    method: "POST",
    route: "keys",
    who: "admin",
    body: { action: "retire", keyId: "key-active" },
  },
  {
    name: "keys POST admin prune",
    method: "POST",
    route: "keys",
    who: "admin",
    body: { action: "prune" },
  },

  // Launcher apps, grants, who am I, public config
  { name: "apps GET anonymous", method: "GET", route: "apps" },
  { name: "apps GET member", method: "GET", route: "apps", who: "member" },
  { name: "apps GET admin", method: "GET", route: "apps", who: "admin" },
  { name: "grants GET anonymous", method: "GET", route: "grants" },
  { name: "grants GET member", method: "GET", route: "grants", who: "member" },
  {
    name: "grants DELETE member from another site",
    method: "DELETE",
    route: "grants",
    who: "member",
    origin: "foreign",
    body: { clientId: "seed-app" },
  },
  {
    name: "grants DELETE anonymous from another site",
    method: "DELETE",
    route: "grants",
    origin: "foreign",
    body: { clientId: "seed-app" },
  },
  {
    name: "grants DELETE anonymous",
    method: "DELETE",
    route: "grants",
    body: { clientId: "seed-app" },
  },
  {
    name: "grants DELETE member bad JSON",
    method: "DELETE",
    route: "grants",
    who: "member",
    body: "{",
  },
  {
    name: "grants DELETE member bad payload",
    method: "DELETE",
    route: "grants",
    who: "member",
    body: {},
  },
  {
    name: "grants DELETE member revokes",
    method: "DELETE",
    route: "grants",
    who: "member",
    body: { clientId: "seed-app" },
  },
  { name: "grants GET member after", method: "GET", route: "grants", who: "member" },
  { name: "me GET anonymous", method: "GET", route: "me" },
  { name: "me GET member", method: "GET", route: "me", who: "member" },
  { name: "me GET admin", method: "GET", route: "me", who: "admin" },
  { name: "config GET", method: "GET", route: "config" },

  // Audit log last: it shows every write above
  { name: "audit GET anonymous", method: "GET", route: "audit" },
  { name: "audit GET member", method: "GET", route: "audit", who: "member" },
  { name: "audit GET admin", method: "GET", route: "audit", who: "admin" },
  {
    name: "audit GET admin filtered",
    method: "GET",
    route: "audit",
    who: "admin",
    query: "?category=admin&outcome=success&q=golden-cli-2&limit=1",
  },
  {
    name: "audit GET admin junk filters",
    method: "GET",
    route: "audit",
    who: "admin",
    query: "?category=bogus&outcome=bogus&limit=abc",
  },
  {
    name: "audit POST admin from another site",
    method: "POST",
    route: "audit",
    who: "admin",
    origin: "foreign",
    body: { action: "prune" },
  },
  { name: "audit POST admin bad JSON", method: "POST", route: "audit", who: "admin", body: "{" },
  {
    name: "audit POST admin days out of range",
    method: "POST",
    route: "audit",
    who: "admin",
    body: { action: "prune", days: 0 },
  },
  {
    name: "audit POST admin without action",
    method: "POST",
    route: "audit",
    who: "admin",
    body: { days: 90 },
  },
  {
    name: "audit POST member",
    method: "POST",
    route: "audit",
    who: "member",
    body: { action: "prune" },
  },
  {
    name: "audit POST admin prunes",
    method: "POST",
    route: "audit",
    who: "admin",
    body: { action: "prune" },
  },
];

/**
 * Where the face answers differently on purpose (plans/scopes.md), with the new answer.
 * - /api/apps needs a session now (U7: `account.apps` is self-only).
 * - An anonymous cross-site DELETE /api/grants is "sign in" first: the Origin check guards a
 *   session's cookie, and an anonymous caller has none.
 */
const INTENDED_CHANGES: Record<string, Recorded> = {
  "apps GET anonymous": { status: 401, body: { error: "Sign in required" } },
  "grants DELETE anonymous from another site": { status: 401, body: { error: "Sign in required" } },
};

/**
 * Fields added to the answers since the recording: old callers ignore them, and everything they
 * read is unchanged, so they are left out before comparing (and tested where they belong).
 * - `testSignIn` on clients, `testIdentity` on users: test sign-in (plans/remy-sport-on-remy-id.md N2).
 */
const ADDED_FIELDS = new Set(["testSignIn", "testIdentity"]);

function withoutAddedFields(value: unknown): Json {
  if (Array.isArray(value)) {
    return value.map(withoutAddedFields);
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !ADDED_FIELDS.has(key))
      .map(([key, child]) => [key, withoutAddedFields(child)]),
  );
}

/** The legacy entry other apps rely on, with no deprecation notice. */
const EXTERNAL = new Set(["POST clients"]);

const SESSIONS: Record<Exclude<Who, "anon">, FakeSession> = {
  admin: {
    user: { id: "u-admin", email: ADMIN, name: "Admin", emailVerified: true },
    session: { id: "s-admin" },
  },
  member: {
    user: { id: "u-member", email: "member@remy-id.test", name: "Member", emailVerified: true },
    session: { id: "s-member" },
  },
};

interface Recorded {
  status: number;
  body: unknown;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** What `bun run register:client` used to send: HMAC-SHA256 over `${ts}.${rawBody}`. */
async function legacySignature(secret: string, ts: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${body}`));
  return toBase64Url(new Uint8Array(sig));
}

async function hmacHeaders(
  kind: NonNullable<Scenario["hmac"]>,
  body: string,
): Promise<Record<string, string>> {
  const now = Date.now();
  const ts = String(kind === "clock-skew" ? now - 10 * 60_000 : now);
  if (kind === "ts-only") {
    return { "x-remy-admin-ts": ts };
  }
  if (kind === "bad-encoding") {
    return { "x-remy-admin-ts": ts, "x-remy-admin-sig": "!!!" };
  }
  const secret = kind === "wrong-secret" ? "not-the-secret" : SECRET;
  return { "x-remy-admin-ts": ts, "x-remy-admin-sig": await legacySignature(secret, ts, body) };
}

type Json = null | boolean | number | string | Array<Json> | { [key: string]: Json };

/** Random ids, secrets and times become placeholders; lists whose order ties on time are sorted. */
function normalize(value: unknown, key = ""): Json {
  if (Array.isArray(value)) {
    const list: Array<unknown> = value;
    const items = list.map((item) => normalize(item));
    if (key === "events") {
      items.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    }
    return items;
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, k)]));
  }
  if (typeof value === "string" && /secret/i.test(key)) {
    return "<secret>";
  }
  if (typeof value === "number" && /(?:At|_at|Seen)$/.test(key)) {
    return "<time>";
  }
  if (key === "id" && typeof value === "string" && value.length >= 20) {
    return "<id>";
  }
  if (typeof value === "string") {
    return value.replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<iso-time>");
  }
  return typeof value === "number" || typeof value === "boolean" ? value : null;
}

async function seed(): Promise<void> {
  const { db } = fx;
  const now = Date.now();
  const insertUser =
    "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)";
  await exec(db, insertUser, "u-admin", "Admin", ADMIN, now, now);
  await exec(db, insertUser, "u-member", "Member", "member@remy-id.test", now, now);
  const insertSession =
    "INSERT INTO session (id, token, userId, createdAt, updatedAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)";
  await exec(db, insertSession, "s-admin", "t-admin", "u-admin", now, now, now + 86_400_000);
  await exec(db, insertSession, "s-member", "t-member", "u-member", now, now, now + 86_400_000);
  const meta = { ip: null, country: null, userAgent: null };
  await registerClient(
    {
      clientId: "seed-app",
      name: "Seed App",
      redirectUris: ["https://seed.example.test/cb"],
      rotate: false,
    },
    "seed",
    meta,
  );
  await registerClient(
    {
      clientId: "staff-app",
      name: "Staff App",
      redirectUris: ["https://staff.example.test/cb"],
      staffOnly: true,
      rotate: false,
    },
    "seed",
    meta,
  );
  await exec(
    db,
    "INSERT INTO oauthConsent (id, clientId, userId, scopes, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    "consent-1",
    "seed-app",
    "u-member",
    '["openid","email"]',
    now,
    now,
  );
  const insertKey =
    "INSERT INTO jwks (id, publicKey, privateKey, createdAt, expiresAt, alg, crv) VALUES (?, ?, ?, ?, ?, ?, ?)";
  await exec(
    db,
    insertKey,
    "key-old",
    "{}",
    "private",
    now - 90 * 86_400_000,
    now - 30 * 86_400_000,
    "EdDSA",
    "Ed25519",
  );
  await exec(
    db,
    insertKey,
    "key-active",
    "{}",
    "private",
    now - 86_400_000,
    null,
    "EdDSA",
    "Ed25519",
  );
  await exec(db, insertKey, "key-new", "{}", "private", now, null, "EdDSA", "Ed25519");
}

/** The Worker env for one scenario: the file's env, without BETTER_AUTH_SECRET when it asks. */
function scenarioEnv(scenario: Scenario): TestWorkerEnv {
  const { BETTER_AUTH_SECRET: _testSecret, ...env } = fx.env;
  return scenario.noSecret ? env : { ...env, BETTER_AUTH_SECRET: SECRET };
}

async function run(scenario: Scenario): Promise<{ recorded: Recorded; headers: Headers }> {
  const raw =
    scenario.body === undefined
      ? undefined
      : typeof scenario.body === "string"
        ? scenario.body
        : JSON.stringify(scenario.body);
  const origin = scenario.origin ?? "same";
  const headers: Record<string, string> = {
    "user-agent": "golden-test",
    ...(raw === undefined ? null : { "content-type": "application/json" }),
    ...(origin === "same" && scenario.method !== "GET" ? { origin: ORIGIN } : null),
    ...(origin === "foreign" ? { origin: "https://evil.example" } : null),
    ...(scenario.hmac ? await hmacHeaders(scenario.hmac, raw ?? "") : null),
  };
  const request = new Request(`${ORIGIN}/api/${scenario.route}${scenario.query ?? ""}`, {
    method: scenario.method,
    headers,
    ...(raw === undefined ? null : { body: raw }),
  });
  current.session = scenario.who && scenario.who !== "anon" ? SESSIONS[scenario.who] : null;
  // Each route file is `restFace("/api/<route>")` (tests/unity.test.ts holds that), so this is it,
  // in its own request scope as the Worker would run it.
  const response = await fx.run(() =>
    serveRest(`/api/${scenario.route}`, request, scenarioEnv(scenario)),
  );
  const text = await response.text();
  const body: unknown = text ? JSON.parse(text) : null;
  return {
    recorded: { status: response.status, body: normalize(body) },
    headers: response.headers,
  };
}

function readGolden(): Record<string, Recorded> {
  const parsed: unknown = JSON.parse(readFileSync(GOLDEN, "utf8"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- our own recorded fixture
  return parsed as Record<string, Recorded>;
}

describe("legacy REST routes (the face) answer as the hand-written handlers did", () => {
  const results = new Map<string, { recorded: Recorded; headers: Headers }>();
  /** The `legacy_rest` lines each scenario logged (step 12 counts them in Workers logs). */
  const logged = new Map<string, Array<string>>();

  beforeAll(async () => {
    await fx.run(seed);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const scenario of SCENARIOS) {
      const before = log.mock.calls.length;
      results.set(scenario.name, await run(scenario));
      logged.set(
        scenario.name,
        log.mock.calls
          .slice(before)
          .flatMap((args) => (args[0] === "remy-id: legacy_rest" ? [String(args[1])] : [])),
      );
    }
    log.mockRestore();
    if (RECORD) {
      mkdirSync(dirname(GOLDEN.pathname), { recursive: true });
      const out = Object.fromEntries([...results].map(([name, r]) => [name, r.recorded]));
      writeFileSync(GOLDEN, `${JSON.stringify(out, null, 2)}\n`);
    }
  });

  it("has unique scenario names", () => {
    expect(new Set(SCENARIOS.map((s) => s.name)).size).toBe(SCENARIOS.length);
  });

  it("gives every scenario the recorded status and body (or its intended change)", () => {
    const golden = readGolden();
    expect(Object.keys(golden).sort()).toEqual(SCENARIOS.map((s) => s.name).sort());
    for (const scenario of SCENARIOS) {
      const expected =
        (RECORD ? undefined : INTENDED_CHANGES[scenario.name]) ?? golden[scenario.name];
      const recorded = results.get(scenario.name)?.recorded;
      const got =
        RECORD || !recorded ? recorded : { ...recorded, body: withoutAddedFields(recorded.body) };
      expect(got, scenario.name).toEqual(expected);
    }
  });

  it.skipIf(RECORD)(
    "marks every entry but POST /api/clients deprecated, and none is cached",
    () => {
      for (const scenario of SCENARIOS) {
        const headers = results.get(scenario.name)?.headers;
        const external = EXTERNAL.has(`${scenario.method} ${scenario.route}`);
        const lines = logged.get(scenario.name) ?? [];
        expect(lines.length, scenario.name).toBe(external ? 0 : 1);
        for (const line of lines) {
          expect(JSON.parse(line), scenario.name).toMatchObject({
            door: `${scenario.method} /api/${scenario.route}`,
            status: results.get(scenario.name)?.recorded.status,
          });
        }
        expect(headers?.get("cache-control"), scenario.name).toBe("no-store");
        expect(headers?.get("deprecation"), scenario.name).toBe(external ? null : "true");
        expect(headers?.get("link"), scenario.name).toBe(
          external ? null : '</api/rpc>; rel="successor-version"',
        );
      }
    },
  );
});
