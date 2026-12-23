// Behaviour tests for the admin decisions D2, D4, D5, D6 and D7 in plans/alignment.md, run against
// a real SQLite database built from the D1 migrations (node:sqlite behind a D1-shaped adapter), so
// the SQL that runs on Cloudflare D1 is the SQL under test.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { call } from "@orpc/server";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { z } from "zod";
import { router } from "../src/app/router";
import { RegisterClientInputSchema } from "../src/contract/admin";
import { isAdminError } from "../src/lib/admin";
import type { D1DatabaseLike } from "../src/lib/admin";
import { listLauncherApps } from "../src/lib/apps";
import { classifyAuditEvent, listAudit } from "../src/lib/audit";
import { listClients, registerClient } from "../src/lib/clients";
import { listKeys, pruneKeys, retireKey, serializeKeys } from "../src/lib/keys";
import { setClientStaffOnly } from "../src/lib/policy";
import { listUsers, revokeUserSessions } from "../src/lib/users";

const ADMIN = "admin@remy-id.test";
const META = { ip: null, country: null, userAgent: null };
const HOUR = 60 * 60 * 1000;

const MIGRATIONS = new URL("../src/db/migrations/", import.meta.url);

type SqlValue = null | number | bigint | string;
type SqlRow = Record<string, SqlValue | Uint8Array>;

// The type-aware linter does not load Node's types for tests/ (outside tsconfig "include"), so
// node:fs and node:sqlite are error types there; these few lines are the only place they are touched.

/** The slice of node:sqlite these tests use. */
interface SqliteStatement {
  get(...values: Array<SqlValue>): SqlRow | undefined;
  all(...values: Array<SqlValue>): Array<SqlRow>;
  run(...values: Array<SqlValue>): { changes: number | bigint };
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

function openSqlite(): SqliteDatabase {
  // oxlint-disable-next-line typescript/no-unsafe-call, typescript/no-unsafe-return -- see above
  return new DatabaseSync(":memory:");
}

/** Every D1 migration's SQL, oldest first. */
function migrationSql(): Array<string> {
  // oxlint-disable-next-line typescript/no-unsafe-call -- see above
  const names: Array<string> = readdirSync(MIGRATIONS);
  return names
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name): string => {
      // oxlint-disable-next-line typescript/no-unsafe-call, typescript/no-unsafe-return -- see above
      return readFileSync(new URL(name, MIGRATIONS), "utf8");
    });
}

/** Fresh in-memory database with the production schema (every D1 migration, in order). */
function freshDb(): { sqlite: SqliteDatabase; db: D1DatabaseLike } {
  const sqlite = openSqlite();
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const sql of migrationSql()) {
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) {
        sqlite.exec(statement);
      }
    }
  }
  return { sqlite, db: d1(sqlite) };
}

function toSqlValues(values: Array<unknown>): Array<SqlValue> {
  return values.map((v) => {
    if (v === null || typeof v === "number" || typeof v === "bigint" || typeof v === "string") {
      return v;
    }
    if (typeof v === "boolean") {
      return v ? 1 : 0;
    }
    throw new Error(`Unsupported bind value: ${String(v)}`);
  });
}

/** The subset of the D1 API remy-id uses (prepare/bind/first/all/run), over node:sqlite. */
function d1(sqlite: SqliteDatabase): D1DatabaseLike {
  const bound = (query: string, raw: Array<unknown>) => {
    const values = toSqlValues(raw);
    return {
      async first<T>(): Promise<T | null> {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
        return (sqlite.prepare(query).get(...values) ?? null) as T | null;
      },
      async all<T>(): Promise<{ results: Array<T> }> {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
        return { results: sqlite.prepare(query).all(...values) as Array<T> };
      },
      async run(): Promise<{ changes: number | bigint }> {
        return sqlite.prepare(query).run(...values);
      },
    };
  };
  return {
    prepare(query: string) {
      return {
        bind: (...values: Array<unknown>) => bound(query, values),
        all: <T>() => bound(query, []).all<T>(),
      };
    },
  };
}

function insertUser(sqlite: SqliteDatabase, id: string, email: string, createdAt = Date.now()) {
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    )
    .run(id, `Name ${id}`, email, createdAt, createdAt);
}

function insertSession(sqlite: SqliteDatabase, id: string, userId: string, expiresAt: number) {
  const now = Date.now();
  sqlite
    .prepare(
      "INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(id, expiresAt, `tok-${id}`, now, now, userId);
}

function insertTokens(sqlite: SqliteDatabase, id: string, userId: string, clientId: string) {
  const now = Date.now();
  sqlite
    .prepare(
      "INSERT INTO oauthRefreshToken (id, token, clientId, userId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(`r-${id}`, `rt-${id}`, clientId, userId, now + 30 * 24 * HOUR, now, '["openid"]');
  sqlite
    .prepare(
      "INSERT INTO oauthAccessToken (id, token, clientId, userId, refreshId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(`a-${id}`, `at-${id}`, clientId, userId, `r-${id}`, now + HOUR, now, '["openid"]');
}

function countRows(sqlite: SqliteDatabase, sql: string, ...values: Array<SqlValue>): number {
  const row = sqlite.prepare(sql).get(...values);
  return Number(row?.n ?? 0);
}

async function register(db: D1DatabaseLike, raw: z.input<typeof RegisterClientInputSchema>) {
  return registerClient(db, RegisterClientInputSchema.parse(raw), ADMIN, META);
}

function ids(apps: Array<{ clientId: string }>): Array<string> {
  return apps.map((a) => a.clientId);
}

async function clientById(db: D1DatabaseLike, clientId: string) {
  const { clients } = await listClients(db);
  const client = clients.find((c) => c.clientId === clientId);
  if (!client) {
    throw new Error(`no client ${clientId}`);
  }
  return client;
}

async function adminError(promise: Promise<unknown>) {
  const error: unknown = await promise.then(
    () => null,
    (error_: unknown) => error_,
  );
  expect(isAdminError(error)).toBe(true);
  return error;
}

let sqlite: SqliteDatabase;
let db: D1DatabaseLike;
beforeEach(() => {
  ({ sqlite, db } = freshDb());
});

describe("D2: re-registering an existing client keeps its policy unless sent explicitly", () => {
  const redirectUris = ["https://app.example.test/api/auth/callback/remy-id"];

  it("keeps staff-only, skipConsent and scopes on a plain re-sync (register:client body)", async () => {
    await register(db, {
      clientId: "app",
      name: "App",
      redirectUris,
      scopes: ["openid", "email"],
      skipConsent: false,
      staffOnly: true,
    });
    // Exactly what `bun run register:client` sends for an existing client.
    const result = await register(db, { clientId: "app", name: "App v2", redirectUris });
    expect(result).toEqual({ outcome: "updated", clientId: "app", clientSecret: null });
    const client = await clientById(db, "app");
    expect(client).toMatchObject({
      name: "App v2",
      staffOnly: true,
      skipConsent: false,
      scopes: ["openid", "email"],
      applicationType: "web",
    });
  });

  it("keeps the policy on rotate too, and returns a new secret", async () => {
    await register(db, { clientId: "app", name: "App", redirectUris, staffOnly: true });
    const result = await register(db, { clientId: "app", name: "App", redirectUris, rotate: true });
    expect(result.outcome).toBe("rotated");
    expect(result.clientSecret).toBeTypeOf("string");
    expect(await clientById(db, "app")).toMatchObject({ staffOnly: true, skipConsent: true });
  });

  it("applies explicitly sent values (the `bun run setup mcp` call)", async () => {
    await register(db, { clientId: "mcp", name: "MCP", redirectUris, skipConsent: false });
    const result = await register(db, {
      clientId: "mcp",
      name: "MCP",
      applicationType: "web",
      redirectUris,
      staffOnly: true,
      skipConsent: true,
      rotate: true,
    });
    expect(result.outcome).toBe("rotated");
    expect(await clientById(db, "mcp")).toMatchObject({ staffOnly: true, skipConsent: true });

    await register(db, { clientId: "mcp", name: "MCP", redirectUris, staffOnly: false });
    expect((await clientById(db, "mcp")).staffOnly).toBe(false);
  });

  it("uses the historical defaults on create", async () => {
    const result = await register(db, { clientId: "new", name: "New", redirectUris });
    expect(result.outcome).toBe("created");
    expect(await clientById(db, "new")).toMatchObject({
      applicationType: "web",
      staffOnly: false,
      skipConsent: true,
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  });

  it("keeps a native client native and service scopes when they are omitted", async () => {
    await register(db, {
      clientId: "ios",
      name: "iOS",
      applicationType: "native",
      redirectUris: ["net.example.app:/cb"],
    });
    await register(db, { clientId: "ios", name: "iOS", redirectUris: ["net.example.app:/cb"] });
    expect((await clientById(db, "ios")).applicationType).toBe("native");

    await register(db, {
      clientId: "svc",
      name: "Svc",
      applicationType: "service",
      clientCredentialsScopes: ["workforce:sync"],
    });
    await register(db, { clientId: "svc", name: "Svc 2" });
    expect(await clientById(db, "svc")).toMatchObject({
      applicationType: "service",
      clientCredentialsScopes: ["workforce:sync"],
    });
  });

  it("refuses to change an existing client's type by re-registering", async () => {
    await register(db, { clientId: "app", name: "App", redirectUris });
    const error = await adminError(
      register(db, {
        clientId: "app",
        name: "App",
        applicationType: "native",
        redirectUris: ["net.example.app:/cb"],
      }),
    );
    expect(error).toMatchObject({ adminStatus: 400 });
  });
});

describe("D4: signing key labels are true", () => {
  it("labels a retiring newest key Retiring (and still Signing)", () => {
    const now = 1_000_000;
    const keys = serializeKeys(
      [
        { id: "old", alg: "EdDSA", crv: null, createdAt: 1, expiresAt: null },
        { id: "new", alg: "EdDSA", crv: null, createdAt: 2, expiresAt: now + 10 },
      ],
      now,
    );
    expect(keys.map((k) => [k.id, k.status, k.signing])).toEqual([
      ["new", "retiring", true],
      ["old", "active", false],
    ]);
  });

  it("never marks an expired key as signing", () => {
    const now = 1_000_000;
    const keys = serializeKeys(
      [
        { id: "a", alg: null, crv: null, createdAt: 1, expiresAt: null },
        { id: "b", alg: null, crv: null, createdAt: 2, expiresAt: now - 1 },
      ],
      now,
    );
    expect(keys.map((k) => [k.id, k.status, k.signing])).toEqual([
      ["b", "expired", false],
      ["a", "active", true],
    ]);
  });

  it("retire: 404 on unknown key, 400 on retiring/expired, Retiring after success", async () => {
    const now = Date.now();
    const insert = sqlite.prepare(
      "INSERT INTO jwks (id, publicKey, privateKey, createdAt, expiresAt, alg) VALUES (?, '{}', '{}', ?, ?, 'EdDSA')",
    );
    insert.run("k-expired", now - 3 * HOUR, now - HOUR);
    insert.run("k-active", now - 2 * HOUR, null);

    expect(await adminError(retireKey(db, "nope", ADMIN, META))).toMatchObject({
      adminStatus: 404,
    });
    expect(await adminError(retireKey(db, "k-expired", ADMIN, META))).toMatchObject({
      adminStatus: 400,
    });

    const { keys } = await retireKey(db, "k-active", ADMIN, META);
    const retired = keys.find((k) => k.id === "k-active");
    expect(retired).toMatchObject({ status: "retiring", signing: true });
    expect(await adminError(retireKey(db, "k-active", ADMIN, META))).toMatchObject({
      adminStatus: 400,
    });
  });

  it("prune reports how many expired keys it removed", async () => {
    const now = Date.now();
    const insert = sqlite.prepare(
      "INSERT INTO jwks (id, publicKey, privateKey, createdAt, expiresAt) VALUES (?, '{}', '{}', ?, ?)",
    );
    insert.run("gone-1", now - 5 * HOUR, now - 2 * HOUR);
    insert.run("gone-2", now - 4 * HOUR, now - HOUR);
    insert.run("keep", now - 3 * HOUR, null);
    const result = await pruneKeys(db, ADMIN, META);
    expect(result.pruned).toBe(2);
    expect(result.keys.map((k) => k.id)).toEqual(["keep"]);
    expect((await pruneKeys(db, ADMIN, META)).pruned).toBe(0);
    expect((await listKeys(db)).keys).toHaveLength(1);
  });
});

describe("D5: revoke sessions also revokes the user's app tokens", () => {
  it("deletes sessions, access and refresh tokens of that user only, keeps consents, and audits", async () => {
    await register(db, { clientId: "app", name: "App", redirectUris: ["https://a.test/cb"] });
    insertUser(sqlite, "u1", "one@example.test");
    insertUser(sqlite, "u2", "two@example.test");
    insertSession(sqlite, "s1", "u1", Date.now() + HOUR);
    insertSession(sqlite, "s2", "u1", Date.now() + HOUR);
    insertSession(sqlite, "s3", "u2", Date.now() + HOUR);
    insertTokens(sqlite, "t1", "u1", "app");
    insertTokens(sqlite, "t2", "u2", "app");
    sqlite
      .prepare(
        "INSERT INTO oauthConsent (id, clientId, userId, scopes, createdAt, updatedAt) VALUES ('c1', 'app', 'u1', '[]', 0, 0)",
      )
      .run();

    const before = await listUsers(db, { ADMIN_EMAILS: ADMIN }, { search: "one@" });
    expect(before.users[0]).toMatchObject({ id: "u1", activeSessions: 2, appTokens: 2 });

    const result = await revokeUserSessions(db, "u1", ADMIN, META);
    expect(result).toEqual({
      ok: true,
      userId: "u1",
      sessions: 2,
      accessTokens: 1,
      refreshTokens: 1,
    });
    const n = (table: string, userId: string) =>
      countRows(sqlite, `SELECT COUNT(*) AS n FROM ${table} WHERE userId = ?`, userId);
    expect([n("session", "u1"), n("oauthAccessToken", "u1"), n("oauthRefreshToken", "u1")]).toEqual(
      [0, 0, 0],
    );
    expect([n("session", "u2"), n("oauthAccessToken", "u2"), n("oauthRefreshToken", "u2")]).toEqual(
      [1, 1, 1],
    );
    expect(n("oauthConsent", "u1")).toBe(1);

    const { events } = await listAudit(db, { search: "one@example.test" });
    expect(events[0]).toMatchObject({ action: "user.sessions_revoked", actorEmail: ADMIN });
    expect(events[0].detail).toBe(
      "Revoked 2 sessions, 1 access token and 1 refresh token for one@example.test",
    );
  });

  it("404s for an unknown user", async () => {
    expect(await adminError(revokeUserSessions(db, "nobody", ADMIN, META))).toMatchObject({
      adminStatus: 404,
    });
  });
});

describe("D6: the app launcher hides staff-only apps from non-staff", () => {
  it("lists staff-only apps for staff only (and hides them by default)", async () => {
    await register(db, { clientId: "open", name: "Open", redirectUris: ["https://open.test/cb"] });
    await register(db, {
      clientId: "staff",
      name: "Staff",
      redirectUris: ["https://staff.test/cb"],
      staffOnly: true,
    });
    expect(ids(await listLauncherApps(db, { isStaff: true }))).toEqual(["open", "staff"]);
    expect(ids(await listLauncherApps(db, { isStaff: false }))).toEqual(["open"]);
    expect(ids(await listLauncherApps(db))).toEqual(["open"]);

    await setClientStaffOnly(db, "staff", false);
    expect(ids(await listLauncherApps(db, { isStaff: false }))).toEqual(["open", "staff"]);
  });
});

describe("D7: summaries and search are exact beyond the old 250/500-row windows", () => {
  it("counts every user and staff member, and searches the whole table", async () => {
    const base = Date.now() - 10_000;
    sqlite.exec("BEGIN");
    for (let i = 0; i < 620; i++) {
      // The oldest user is staff, far outside the newest-500 window the old code looked at.
      insertUser(sqlite, `u${i}`, i === 0 ? ADMIN : `user${i}@example.test`, base + i);
    }
    sqlite.exec("COMMIT");
    insertSession(sqlite, "s-old", "u0", Date.now() + HOUR);
    insertSession(sqlite, "s-expired", "u1", Date.now() - HOUR);

    const env = { ADMIN_EMAILS: `${ADMIN}, nobody@example.test` };
    const all = await listUsers(db, env, { limit: 250 });
    expect(all.summary).toEqual({ totalUsers: 620, adminUsers: 1, activeSessions: 1 });
    expect(all.matched).toBe(620);
    expect(all.users).toHaveLength(250);
    expect(all.users[0].id).toBe("u619");

    const found = await listUsers(db, env, { search: "ADMIN@remy" });
    expect(found.matched).toBe(1);
    expect(found.users[0]).toMatchObject({ id: "u0", isAdmin: true, activeSessions: 1 });

    const some = await listUsers(db, env, { search: "user6", limit: 5 });
    // user6, user60-69, user600-619 → 1 + 10 + 20
    expect(some.matched).toBe(31);
    expect(some.users).toHaveLength(5);
  });

  it("summarises every audit event of the last 24h and filters the whole log", async () => {
    const now = Date.now();
    const insert = sqlite.prepare(
      "INSERT INTO audit_log (id, action, actorEmail, target, createdAt) VALUES (?, ?, ?, ?, ?)",
    );
    const actions = ["auth.otp_sent", "auth.otp_failed", "client.updated", "auth.access_denied"];
    sqlite.exec("BEGIN");
    for (let i = 0; i < 700; i++) {
      insert.run(`e${i}`, actions[i % actions.length], `a${i}@example.test`, null, now - i * 1000);
    }
    // Old events count for filters/search but not for the 24h summary.
    insert.run("old-1", "client.created", "old@example.test", "needle", now - 48 * HOUR);
    sqlite.exec("COMMIT");

    const data = await listAudit(db, { limit: 250 });
    expect(data.summary24h).toEqual({
      total: 700,
      succeeded: 350,
      failed: 350,
      auth: 525,
      admin: 175,
    });
    expect(data.matched).toBe(701);
    expect(data.events).toHaveLength(250);

    expect((await listAudit(db, { category: "admin" })).matched).toBe(176);
    expect((await listAudit(db, { outcome: "failure" })).matched).toBe(350);
    expect((await listAudit(db, { category: "auth", outcome: "success" })).matched).toBe(175);
    const needle = await listAudit(db, { search: "NEEDLE" });
    expect(needle.matched).toBe(1);
    expect(needle.events[0].id).toBe("old-1");
  });

  it("classifies in SQL exactly like classifyAuditEvent", async () => {
    const actions = [
      "auth.otp_sent",
      "auth.signin_failed",
      "AUTH.upper",
      "client.error_seen",
      "grant.revoked",
      "user.Failed_upper",
      "keys.blocked",
      "auth_without_dot",
    ];
    const insert = sqlite.prepare("INSERT INTO audit_log (id, action, createdAt) VALUES (?, ?, ?)");
    actions.forEach((action, i) => insert.run(`c${i}`, action, Date.now() - i));
    for (const category of ["auth", "admin"] as const) {
      for (const outcome of ["success", "failure"] as const) {
        const expected = actions.filter((a) => {
          const c = classifyAuditEvent(a);
          return c.category === category && c.outcome === outcome;
        });
        const { events } = await listAudit(db, { category, outcome });
        expect(events.map((e) => e.action).sort(), `${category}/${outcome}`).toEqual(
          expected.sort(),
        );
      }
    }
  });
});

describe("oRPC procedures surface the new errors with the right codes", () => {
  it("keys.retire on an unknown key is NOT_FOUND", async () => {
    await expect(
      call(
        router.keys.retire,
        { keyId: "missing" },
        { context: { userEmail: ADMIN, env: { ADMIN_EMAILS: ADMIN, DB: db } } },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Signing key not found: missing" });
  });
});
