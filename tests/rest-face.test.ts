// POST /api/clients, the one legacy REST route other Remy apps' setup scripts call (plans/scopes.md
// "REST face"; the other 14 went with step 12). Its answers are pinned in
// tests/goldens/rest-face.json, recorded from the hand-written handler the face replaced
// (2026-12-23), and every scenario below must still give the same status and body. Re-record only
// on purpose, after checking the diff:
//   REST_FACE_RECORD=1 bunx vp test run tests/rest-face.test.ts
// The scenarios run in order against one database (Void's local D1, tests/_env.ts), each request in
// its own request scope as the Worker runs it.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { serveRest } from "../src/app/rest-face";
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

/** One POST /api/clients request. */
interface Scenario {
  name: string;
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
  {
    name: "clients POST admin from another site",
    who: "admin",
    origin: "foreign",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST anonymous",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST member",
    who: "member",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST admin bad JSON",
    who: "admin",
    body: "{",
  },
  {
    name: "clients POST admin bad payload",
    who: "admin",
    body: { name: "" },
  },
  {
    name: "clients POST admin creates",
    who: "admin",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST admin again (already exists)",
    who: "admin",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB },
  },
  {
    name: "clients POST admin rotate",
    who: "admin",
    body: { clientId: "golden-web", name: "Golden Web", ...WEB, rotate: true },
  },
  {
    name: "clients POST HMAC creates",
    hmac: "valid",
    body: { clientId: "golden-cli", name: "Golden CLI", ...WEB },
  },
  {
    name: "clients POST HMAC wrong secret",
    hmac: "wrong-secret",
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC bad encoding",
    hmac: "bad-encoding",
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC clock skew",
    hmac: "clock-skew",
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC timestamp only",
    hmac: "ts-only",
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC without a secret on the Worker",
    hmac: "valid",
    noSecret: true,
    body: { clientId: "golden-x", name: "X", ...WEB },
  },
  {
    name: "clients POST HMAC bad payload",
    hmac: "valid",
    body: { name: "" },
  },
  {
    name: "clients POST HMAC bad JSON",
    hmac: "valid",
    body: "{",
  },
  {
    name: "clients POST HMAC from another site",
    hmac: "valid",
    origin: "foreign",
    body: { clientId: "golden-cli-2", name: "Golden CLI 2", ...WEB },
  },
];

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

/** Random secrets become a placeholder. */
function normalize(value: unknown, key = ""): Json {
  if (Array.isArray(value)) {
    const list: Array<unknown> = value;
    return list.map((item) => normalize(item));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, k)]));
  }
  if (typeof value === "string" && /secret/i.test(key)) {
    return "<secret>";
  }
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : null;
}

/** The two people who sign in: staff (ADMIN_EMAILS) and a member, each with a session. */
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
}

/** The Worker env for one scenario: the file's env, without BETTER_AUTH_SECRET when it asks. */
function scenarioEnv(scenario: Scenario): TestWorkerEnv {
  const { BETTER_AUTH_SECRET: _testSecret, ...env } = fx.env;
  return scenario.noSecret ? env : { ...env, BETTER_AUTH_SECRET: SECRET };
}

async function send(
  request: Request,
  scenario: Scenario = { name: "" },
): Promise<{ recorded: Recorded; headers: Headers }> {
  current.session = scenario.who && scenario.who !== "anon" ? SESSIONS[scenario.who] : null;
  // The route file is `restFace("/api/clients")` (tests/unity.test.ts holds that), so this is it,
  // in its own request scope as the Worker would run it.
  const response = await fx.run(() => serveRest("/api/clients", request, scenarioEnv(scenario)));
  const text = await response.text();
  const body: unknown = text ? JSON.parse(text) : null;
  return {
    recorded: { status: response.status, body: normalize(body) },
    headers: response.headers,
  };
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
    ...(origin === "same" ? { origin: ORIGIN } : null),
    ...(origin === "foreign" ? { origin: "https://evil.example" } : null),
    ...(scenario.hmac ? await hmacHeaders(scenario.hmac, raw ?? "") : null),
  };
  const request = new Request(`${ORIGIN}/api/clients`, {
    method: "POST",
    headers,
    ...(raw === undefined ? null : { body: raw }),
  });
  return send(request, scenario);
}

function readGolden(): Record<string, Recorded> {
  const parsed: unknown = JSON.parse(readFileSync(GOLDEN, "utf8"));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- our own recorded fixture
  return parsed as Record<string, Recorded>;
}

describe("POST /api/clients (the REST face) answers as the hand-written handler did", () => {
  const results = new Map<string, { recorded: Recorded; headers: Headers }>();

  beforeAll(async () => {
    await fx.run(seed);
    for (const scenario of SCENARIOS) {
      results.set(scenario.name, await run(scenario));
    }
    if (RECORD) {
      mkdirSync(dirname(GOLDEN.pathname), { recursive: true });
      const out = Object.fromEntries([...results].map(([name, r]) => [name, r.recorded]));
      writeFileSync(GOLDEN, `${JSON.stringify(out, null, 2)}\n`);
    }
  });

  it("has unique scenario names", () => {
    expect(new Set(SCENARIOS.map((s) => s.name)).size).toBe(SCENARIOS.length);
  });

  it("gives every scenario the recorded status and body", () => {
    const golden = readGolden();
    expect(Object.keys(golden).sort()).toEqual(SCENARIOS.map((s) => s.name).sort());
    for (const scenario of SCENARIOS) {
      const expected = golden[scenario.name];
      const got = results.get(scenario.name)?.recorded;
      expect(got, scenario.name).toEqual(expected);
      // toEqual ignores key order, and apps read these bodies as text too: oRPC answers in its
      // output schema's order, so a reordered schema must fail here as well.
      expect(JSON.stringify(got), `${scenario.name} (key order)`).toBe(JSON.stringify(expected));
    }
  });

  it.skipIf(RECORD)("is never cached, and carries no deprecation notice", () => {
    for (const scenario of SCENARIOS) {
      const headers = results.get(scenario.name)?.headers;
      expect(headers?.get("cache-control"), scenario.name).toBe("no-store");
      expect(headers?.get("deprecation"), scenario.name).toBeNull();
      expect(headers?.get("link"), scenario.name).toBeNull();
    }
  });

  it("answers 405 to any other method (the route file exports only POST)", async () => {
    for (const method of ["GET", "PATCH", "DELETE"]) {
      const { recorded, headers } = await send(
        new Request(`${ORIGIN}/api/clients`, { method, headers: { origin: ORIGIN } }),
        { name: method, who: "admin" },
      );
      expect(recorded, method).toEqual({ status: 405, body: { error: "Method not allowed" } });
      expect(headers.get("cache-control"), method).toBe("no-store");
    }
  });
});
