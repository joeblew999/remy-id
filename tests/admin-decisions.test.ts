// Behaviour tests for the admin decisions D2, D4-D7, D11 and D12 in plans/alignment.md, run against
// Void's local D1 with every migration applied (tests/_env.ts), so the SQL that runs on Cloudflare
// D1 is the SQL under test.
import { call, createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { z } from "zod";
import { ADMIN_CLI_ACTIONS, isUsageError } from "../cli/admin-commands";
import type { CommandContext } from "../cli/admin-commands";
import { router } from "../src/app/router";
import { RegisterClientInputSchema } from "../src/contract/admin";
import { isAdminError } from "../src/lib/admin";
import { listLauncherApps } from "../src/lib/apps";
import { classifyAuditEvent, listAudit } from "../src/lib/audit";
import {
  CLIENT_DELETE_EFFECT,
  MCP_CONNECTOR_CLIENT_ID,
  clientDeleteBlocker,
  clientSummary,
} from "../src/lib/admin-catalog";
import {
  deleteClient,
  deleteDisabledClient,
  listClients,
  registerClient,
} from "../src/lib/clients";
import { listKeys, pruneKeys, retireKey, serializeKeys } from "../src/lib/keys";
import { setClientStaffOnly } from "../src/lib/policy";
import { removeCommand } from "../src/lib/setup-checklist";
import { REMY_ID_MCP_CLIENT_ID } from "../src/lib/setup-spec";
import { listUsers, revokeUserSessions } from "../src/lib/users";
import { asSession } from "./_callers";
import { exec, row, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const META = { ip: null, country: null, userAgent: null };
const HOUR = 60 * 60 * 1000;

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });

const INSERT_USER =
  "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)";

async function insertUser(id: string, email: string, createdAt = Date.now()) {
  await exec(fx.db, INSERT_USER, id, `Name ${id}`, email, createdAt, createdAt);
}

async function insertSession(id: string, userId: string, expiresAt: number) {
  const now = Date.now();
  await exec(
    fx.db,
    "INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    expiresAt,
    `tok-${id}`,
    now,
    now,
    userId,
  );
}

async function insertTokens(id: string, userId: string, clientId: string) {
  const now = Date.now();
  await exec(
    fx.db,
    "INSERT INTO oauthRefreshToken (id, token, clientId, userId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)",
    `r-${id}`,
    `rt-${id}`,
    clientId,
    userId,
    now + 30 * 24 * HOUR,
    now,
    '["openid"]',
  );
  await exec(
    fx.db,
    "INSERT INTO oauthAccessToken (id, token, clientId, userId, refreshId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    `a-${id}`,
    `at-${id}`,
    clientId,
    userId,
    `r-${id}`,
    now + HOUR,
    now,
    '["openid"]',
  );
}

/** Many rows of one statement in a single D1 batch (one transaction, as BEGIN/COMMIT was). */
async function insertMany(query: string, rowsOfValues: Array<Array<unknown>>) {
  await fx.db.batch(rowsOfValues.map((values) => fx.db.prepare(query).bind(...values)));
}

async function countRows(query: string, ...values: Array<unknown>): Promise<number> {
  const found = await row<{ n: number | null }>(fx.db, query, ...values);
  return Number(found?.n ?? 0);
}

/** How many rows of `table` belong to `userId`. */
function userRows(table: string, userId: string): Promise<number> {
  return countRows(`SELECT COUNT(*) AS n FROM ${table} WHERE userId = ?`, userId);
}

async function register(raw: z.input<typeof RegisterClientInputSchema>) {
  return registerClient(RegisterClientInputSchema.parse(raw), ADMIN, META);
}

function ids(apps: Array<{ clientId: string }>): Array<string> {
  return apps.map((a) => a.clientId);
}

async function clientById(clientId: string) {
  const { clients } = await listClients();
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

describe("D2: re-registering an existing client keeps its policy unless sent explicitly", () => {
  const redirectUris = ["https://app.example.test/api/auth/callback/remy-id"];

  it("keeps staff-only, skipConsent and scopes on a plain re-sync (register:client body)", async () => {
    await register({
      clientId: "app",
      name: "App",
      redirectUris,
      scopes: ["openid", "email"],
      skipConsent: false,
      staffOnly: true,
    });
    // Exactly what `bun run register:client` sends for an existing client.
    const result = await register({ clientId: "app", name: "App v2", redirectUris });
    expect(result).toEqual({ outcome: "updated", clientId: "app", clientSecret: null });
    const client = await clientById("app");
    expect(client).toMatchObject({
      name: "App v2",
      staffOnly: true,
      skipConsent: false,
      scopes: ["openid", "email"],
      applicationType: "web",
    });
  });

  it("keeps the policy on rotate too, and returns a new secret", async () => {
    await register({ clientId: "app", name: "App", redirectUris, staffOnly: true });
    const result = await register({ clientId: "app", name: "App", redirectUris, rotate: true });
    expect(result.outcome).toBe("rotated");
    expect(result.clientSecret).toBeTypeOf("string");
    expect(await clientById("app")).toMatchObject({ staffOnly: true, skipConsent: true });
  });

  it("applies explicitly sent values (the `bun run setup mcp` call)", async () => {
    await register({ clientId: "mcp", name: "MCP", redirectUris, skipConsent: false });
    const result = await register({
      clientId: "mcp",
      name: "MCP",
      applicationType: "web",
      redirectUris,
      staffOnly: true,
      skipConsent: true,
      rotate: true,
    });
    expect(result.outcome).toBe("rotated");
    expect(await clientById("mcp")).toMatchObject({ staffOnly: true, skipConsent: true });

    await register({ clientId: "mcp", name: "MCP", redirectUris, staffOnly: false });
    expect((await clientById("mcp")).staffOnly).toBe(false);
  });

  it("uses the historical defaults on create", async () => {
    const result = await register({ clientId: "new", name: "New", redirectUris });
    expect(result.outcome).toBe("created");
    expect(await clientById("new")).toMatchObject({
      applicationType: "web",
      staffOnly: false,
      skipConsent: true,
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  });

  it("keeps a native client native and service scopes when they are omitted", async () => {
    await register({
      clientId: "ios",
      name: "iOS",
      applicationType: "native",
      redirectUris: ["net.example.app:/cb"],
    });
    await register({ clientId: "ios", name: "iOS", redirectUris: ["net.example.app:/cb"] });
    expect((await clientById("ios")).applicationType).toBe("native");

    await register({
      clientId: "svc",
      name: "Svc",
      applicationType: "service",
      clientCredentialsScopes: ["workforce:sync"],
    });
    await register({ clientId: "svc", name: "Svc 2" });
    expect(await clientById("svc")).toMatchObject({
      applicationType: "service",
      clientCredentialsScopes: ["workforce:sync"],
    });
  });

  it("refuses to change an existing client's type by re-registering", async () => {
    await register({ clientId: "app", name: "App", redirectUris });
    const error = await adminError(
      register({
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
    await insertMany(
      "INSERT INTO jwks (id, publicKey, privateKey, createdAt, expiresAt, alg) VALUES (?, '{}', '{}', ?, ?, 'EdDSA')",
      [
        ["k-expired", now - 3 * HOUR, now - HOUR],
        ["k-active", now - 2 * HOUR, null],
      ],
    );

    expect(await adminError(retireKey("nope", ADMIN, META))).toMatchObject({
      adminStatus: 404,
    });
    expect(await adminError(retireKey("k-expired", ADMIN, META))).toMatchObject({
      adminStatus: 400,
    });

    const { keys } = await retireKey("k-active", ADMIN, META);
    const retired = keys.find((k) => k.id === "k-active");
    expect(retired).toMatchObject({ status: "retiring", signing: true });
    expect(await adminError(retireKey("k-active", ADMIN, META))).toMatchObject({
      adminStatus: 400,
    });
  });

  it("prune reports how many expired keys it removed", async () => {
    const now = Date.now();
    await insertMany(
      "INSERT INTO jwks (id, publicKey, privateKey, createdAt, expiresAt) VALUES (?, '{}', '{}', ?, ?)",
      [
        ["gone-1", now - 5 * HOUR, now - 2 * HOUR],
        ["gone-2", now - 4 * HOUR, now - HOUR],
        ["keep", now - 3 * HOUR, null],
      ],
    );
    const result = await pruneKeys(ADMIN, META);
    expect(result.pruned).toBe(2);
    expect(result.keys.map((k) => k.id)).toEqual(["keep"]);
    expect((await pruneKeys(ADMIN, META)).pruned).toBe(0);
    expect((await listKeys()).keys).toHaveLength(1);
  });
});

describe("D5: revoke sessions also revokes the user's app tokens", () => {
  it("deletes sessions, access and refresh tokens of that user only, keeps consents, and audits", async () => {
    await register({ clientId: "app", name: "App", redirectUris: ["https://a.test/cb"] });
    await insertUser("u1", "one@example.test");
    await insertUser("u2", "two@example.test");
    await insertSession("s1", "u1", Date.now() + HOUR);
    await insertSession("s2", "u1", Date.now() + HOUR);
    await insertSession("s3", "u2", Date.now() + HOUR);
    await insertTokens("t1", "u1", "app");
    await insertTokens("t2", "u2", "app");
    await exec(
      fx.db,
      "INSERT INTO oauthConsent (id, clientId, userId, scopes, createdAt, updatedAt) VALUES ('c1', 'app', 'u1', '[]', 0, 0)",
    );

    const before = await listUsers({ ADMIN_EMAILS: ADMIN }, { search: "one@" });
    expect(before.users[0]).toMatchObject({ id: "u1", activeSessions: 2, appTokens: 2 });

    const result = await revokeUserSessions("u1", ADMIN, META);
    expect(result).toEqual({
      ok: true,
      userId: "u1",
      sessions: 2,
      accessTokens: 1,
      refreshTokens: 1,
    });
    const tables = ["session", "oauthAccessToken", "oauthRefreshToken"];
    expect(await Promise.all(tables.map((table) => userRows(table, "u1")))).toEqual([0, 0, 0]);
    expect(await Promise.all(tables.map((table) => userRows(table, "u2")))).toEqual([1, 1, 1]);
    expect(await userRows("oauthConsent", "u1")).toBe(1);

    const { events } = await listAudit({ search: "one@example.test" });
    expect(events[0]).toMatchObject({ action: "user.sessions_revoked", actorEmail: ADMIN });
    expect(events[0].detail).toBe(
      "Revoked 2 sessions, 1 access token and 1 refresh token for one@example.test",
    );
  });

  it("404s for an unknown user", async () => {
    expect(await adminError(revokeUserSessions("nobody", ADMIN, META))).toMatchObject({
      adminStatus: 404,
    });
  });
});

describe("D6: the app launcher hides staff-only apps from non-staff", () => {
  it("lists staff-only apps for staff only (and hides them by default)", async () => {
    await register({ clientId: "open", name: "Open", redirectUris: ["https://open.test/cb"] });
    await register({
      clientId: "staff",
      name: "Staff",
      redirectUris: ["https://staff.test/cb"],
      staffOnly: true,
    });
    expect(ids(await listLauncherApps({ isStaff: true }))).toEqual(["open", "staff"]);
    expect(ids(await listLauncherApps({ isStaff: false }))).toEqual(["open"]);
    expect(ids(await listLauncherApps())).toEqual(["open"]);

    await setClientStaffOnly("staff", false);
    expect(ids(await listLauncherApps({ isStaff: false }))).toEqual(["open", "staff"]);
  });
});

describe("D7: summaries and search are exact beyond the old 250/500-row windows", () => {
  it("counts every user and staff member, and searches the whole table", async () => {
    const base = Date.now() - 10_000;
    // The oldest user is staff, far outside the newest-500 window the old code looked at.
    await insertMany(
      INSERT_USER,
      Array.from({ length: 620 }, (_, i) => {
        const email = i === 0 ? ADMIN : `user${i}@example.test`;
        return [`u${i}`, `Name u${i}`, email, base + i, base + i];
      }),
    );
    await insertSession("s-old", "u0", Date.now() + HOUR);
    await insertSession("s-expired", "u1", Date.now() - HOUR);

    const env = { ADMIN_EMAILS: `${ADMIN}, nobody@example.test` };
    const all = await listUsers(env, { limit: 250 });
    expect(all.summary).toEqual({ totalUsers: 620, adminUsers: 1, activeSessions: 1 });
    expect(all.matched).toBe(620);
    expect(all.users).toHaveLength(250);
    expect(all.users[0].id).toBe("u619");

    const found = await listUsers(env, { search: "ADMIN@remy" });
    expect(found.matched).toBe(1);
    expect(found.users[0]).toMatchObject({ id: "u0", isAdmin: true, activeSessions: 1 });

    const some = await listUsers(env, { search: "user6", limit: 5 });
    // user6, user60-69, user600-619 → 1 + 10 + 20
    expect(some.matched).toBe(31);
    expect(some.users).toHaveLength(5);
  });

  it("summarises every audit event of the last 24h and filters the whole log", async () => {
    const now = Date.now();
    const actions = ["auth.otp_sent", "auth.otp_failed", "client.updated", "auth.access_denied"];
    await insertMany(
      "INSERT INTO audit_log (id, action, actorEmail, target, createdAt) VALUES (?, ?, ?, ?, ?)",
      [
        ...Array.from({ length: 700 }, (_, i) => [
          `e${i}`,
          actions[i % actions.length],
          `a${i}@example.test`,
          null,
          now - i * 1000,
        ]),
        // Old events count for filters/search but not for the 24h summary.
        ["old-1", "client.created", "old@example.test", "needle", now - 48 * HOUR],
      ],
    );

    const data = await listAudit({ limit: 250 });
    expect(data.summary24h).toEqual({
      total: 700,
      succeeded: 350,
      failed: 350,
      auth: 525,
      admin: 175,
    });
    expect(data.matched).toBe(701);
    expect(data.events).toHaveLength(250);

    expect((await listAudit({ category: "admin" })).matched).toBe(176);
    expect((await listAudit({ outcome: "failure" })).matched).toBe(350);
    expect((await listAudit({ category: "auth", outcome: "success" })).matched).toBe(175);
    const needle = await listAudit({ search: "NEEDLE" });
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
    await insertMany(
      "INSERT INTO audit_log (id, action, createdAt) VALUES (?, ?, ?)",
      actions.map((action, i) => [`c${i}`, action, Date.now() - i]),
    );
    for (const category of ["auth", "admin"] as const) {
      for (const outcome of ["success", "failure"] as const) {
        const expected = actions.filter((a) => {
          const c = classifyAuditEvent(a);
          return c.category === category && c.outcome === outcome;
        });
        const { events } = await listAudit({ category, outcome });
        expect(events.map((e) => e.action).sort(), `${category}/${outcome}`).toEqual(
          expected.sort(),
        );
      }
    }
  });
});

describe("D12: clients.delete over oRPC (Web, CLI and MCP clients_delete call this)", () => {
  it("refuses active (BAD_REQUEST), unknown (NOT_FOUND) and the MCP client; deletes a disabled one", async () => {
    await insertUser("u1", "one@example.test");
    await insertUser("u2", "two@example.test");
    await clientWithGrants("app");
    await clientWithGrants(REMY_ID_MCP_CLIENT_ID);
    const context = asSession(ADMIN, fx.env);
    const del = (clientId: string) => call(router.clients.delete, { clientId }, { context });

    await expect(del("app")).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: clientDeleteBlocker({ clientId: "app", disabled: false }),
    });
    await expect(del("nope")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Client not found: nope",
    });

    for (const clientId of ["app", REMY_ID_MCP_CLIENT_ID]) {
      await call(router.clients.update, { clientId, disabled: true }, { context });
    }
    await expect(del(REMY_ID_MCP_CLIENT_ID)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await clientRows(REMY_ID_MCP_CLIENT_ID)).oauthClient).toBe(1);

    expect(await del("app")).toEqual({
      ok: true,
      clientId: "app",
      name: "App app",
      accessTokens: 2,
      refreshTokens: 2,
      consents: 1,
    });
    expect(await clientRows("app")).toEqual(NONE_LEFT);
    expect((await listClients()).clients.map((c) => c.clientId)).toEqual([REMY_ID_MCP_CLIENT_ID]);
  });
});

/**
 * Runs `bun run admin clients delete <clientId> [--yes]` through a real oRPC client over the
 * local D1 (the CLI's own procedures, no HTTP).
 */
async function runCliDelete(clientId: string, flagNames: Array<string>) {
  const lines: Array<string> = [];
  const ctx: CommandContext = {
    rpc: createRouterClient(router, {
      context: asSession(ADMIN, fx.env),
    }),
    args: [clientId],
    flags: new Map(flagNames.map((name) => [name, ["true"]])),
    json: false,
    print: (line) => lines.push(line),
  };
  const error: unknown = await ADMIN_CLI_ACTIONS["clients delete"].run(ctx).then(
    () => null,
    (error_: unknown) => error_,
  );
  return { lines, error };
}

describe("D12: bun run admin clients delete", () => {
  beforeEach(async () => {
    await insertUser("u1", "one@example.test");
    await insertUser("u2", "two@example.test");
  });

  it("refuses an active client and points to Disable, even with --yes", async () => {
    await clientWithGrants("app");
    const { error } = await runCliDelete("app", ["yes"]);
    expect(isUsageError(error)).toBe(true);
    expect(String(error)).toContain("Disable app first");
    expect(String(error)).toContain("bun run admin clients disable app");
    expect((await clientRows("app")).oauthClient).toBe(1);
  });

  it("refuses without --yes, printing what Delete does; deletes with --yes", async () => {
    await clientWithGrants("app");
    await exec(fx.db, "UPDATE oauthClient SET disabled = 1 WHERE clientId = 'app'");

    const dry = await runCliDelete("app", []);
    expect(isUsageError(dry.error)).toBe(true);
    expect(String(dry.error)).toContain(CLIENT_DELETE_EFFECT);
    expect(String(dry.error)).toContain("bun run admin clients delete app --yes");
    expect((await clientRows("app")).oauthClient).toBe(1);

    const done = await runCliDelete("app", ["yes"]);
    expect(done.error).toBeNull();
    expect(done.lines[0]).toBe(
      "ok   Delete: App app (app) — removed 2 access tokens, 2 refresh tokens and 1 consent.",
    );
    expect(done.lines[1]).toContain(CLIENT_DELETE_EFFECT);
    expect(await clientRows("app")).toEqual(NONE_LEFT);
  });

  it("refuses the MCP connector's client and unknown ids", async () => {
    await clientWithGrants(REMY_ID_MCP_CLIENT_ID);
    await exec(fx.db, "UPDATE oauthClient SET disabled = 1");
    const mcp = await runCliDelete(REMY_ID_MCP_CLIENT_ID, ["yes"]);
    expect(String(mcp.error)).toContain("bun run setup mcp -- --remove");
    expect((await clientRows(REMY_ID_MCP_CLIENT_ID)).oauthClient).toBe(1);
    // Active, it is still refused for being setup's, never with a hint to disable it.
    await exec(fx.db, "UPDATE oauthClient SET disabled = 0");
    const active = await runCliDelete(REMY_ID_MCP_CLIENT_ID, ["yes"]);
    expect(String(active.error)).toContain("bun run setup mcp -- --remove");
    expect(String(active.error)).not.toContain("clients disable");
    expect(String((await runCliDelete("nope", ["yes"])).error)).toContain("Client not found: nope");
  });
});

describe("oRPC procedures surface the new errors with the right codes", () => {
  it("keys.retire on an unknown key is NOT_FOUND", async () => {
    await expect(
      call(router.keys.retire, { keyId: "missing" }, { context: asSession(ADMIN, fx.env) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Signing key not found: missing" });
  });
});

describe("D11: each client row says where it sends people", () => {
  const web = { applicationType: "web" as const, clientCredentialsScopes: [] };
  it("web: distinct redirect hosts (with port), comma-separated", () => {
    expect(
      clientSummary({
        ...web,
        redirectUris: [
          "https://remy-workforce.gedw99.workers.dev/api/auth/callback/remy-id",
          "https://remy-workforce.gedw99.workers.dev/other",
          "http://localhost:5173/api/auth/callback/remy-id",
        ],
      }),
    ).toBe("remy-workforce.gedw99.workers.dev, localhost:5173");
    expect(clientSummary({ ...web, redirectUris: [] })).toBe("");
  });

  it("native: the redirect URI itself; service: its scopes", () => {
    expect(
      clientSummary({
        applicationType: "native",
        redirectUris: ["net.ubuntusoftware.remy:/oauth/callback"],
        clientCredentialsScopes: [],
      }),
    ).toBe("net.ubuntusoftware.remy:/oauth/callback");
    expect(
      clientSummary({
        applicationType: "service",
        redirectUris: [],
        clientCredentialsScopes: ["audit:read", "users:read"],
      }),
    ).toBe("audit:read users:read");
  });
});

/** A client with one user's tokens, a consent, a resource link and a staff-only policy. */
async function clientWithGrants(clientId: string) {
  await register({
    clientId,
    name: `App ${clientId}`,
    redirectUris: [`https://${clientId}.example.test/cb`],
    staffOnly: true,
  });
  await insertTokens(`${clientId}-1`, "u1", clientId);
  await insertTokens(`${clientId}-2`, "u2", clientId);
  await exec(
    fx.db,
    "INSERT INTO oauthConsent (id, clientId, userId, scopes, createdAt, updatedAt) VALUES (?, ?, 'u1', '[]', 0, 0)",
    `consent-${clientId}`,
    clientId,
  );
  await exec(
    fx.db,
    "INSERT OR IGNORE INTO oauthResource (id, identifier, name) VALUES ('res', 'https://api.example.test', 'API')",
  );
  await exec(
    fx.db,
    "INSERT INTO oauthClientResource (id, clientId, resourceId) VALUES (?, ?, 'https://api.example.test')",
    `link-${clientId}`,
    clientId,
  );
}

/** Rows left in every table that holds rows for this client. */
async function clientRows(clientId: string): Promise<Record<string, number>> {
  const tables = [
    "oauthAccessToken",
    "oauthRefreshToken",
    "oauthConsent",
    "oauthClientResource",
    "client_policy",
    "oauthClient",
  ];
  const counts = await Promise.all(
    tables.map((table) =>
      countRows(`SELECT COUNT(*) AS n FROM ${table} WHERE clientId = ?`, clientId),
    ),
  );
  return Object.fromEntries(tables.map((table, i) => [table, counts[i]]));
}

const NONE_LEFT = {
  oauthAccessToken: 0,
  oauthRefreshToken: 0,
  oauthConsent: 0,
  oauthClientResource: 0,
  client_policy: 0,
  oauthClient: 0,
};

describe("D12: Delete removes a disabled client and everything hanging off it", () => {
  beforeEach(async () => {
    await insertUser("u1", "one@example.test");
    await insertUser("u2", "two@example.test");
  });

  it("deleteClient removes the client's rows in every table, only for that client, and audits", async () => {
    await clientWithGrants("gone");
    await clientWithGrants("kept");
    expect(await clientRows("gone")).toEqual({
      oauthAccessToken: 2,
      oauthRefreshToken: 2,
      oauthConsent: 1,
      oauthClientResource: 1,
      client_policy: 1,
      oauthClient: 1,
    });
    const removed = await deleteClient("gone", ADMIN, META, "test detail");
    expect(removed).toEqual({ accessTokens: 2, refreshTokens: 2, consents: 1 });
    expect(await clientRows("gone")).toEqual(NONE_LEFT);
    expect((await clientRows("kept")).oauthAccessToken).toBe(2);
    expect((await clientRows("kept")).oauthClient).toBe(1);
    expect(await deleteClient("gone", ADMIN, META, "again")).toBeNull();

    const { events } = await listAudit({ search: "test detail" });
    expect(events[0]).toMatchObject({
      action: "client.deleted",
      actorEmail: ADMIN,
      target: "gone",
      detail: "test detail",
    });
  });

  it("refuses an active client with the shared message, then deletes it once disabled", async () => {
    await clientWithGrants("app");
    const active = await adminError(deleteDisabledClient("app", ADMIN, META));
    expect(active).toMatchObject({
      adminStatus: 400,
      message: "Disable app first — Disable is the reversible off switch; Delete is the cleanup.",
    });
    expect((await clientRows("app")).oauthClient).toBe(1);

    await exec(fx.db, "UPDATE oauthClient SET disabled = 1 WHERE clientId = 'app'");
    const result = await deleteDisabledClient("app", ADMIN, META);
    expect(result).toEqual({
      ok: true,
      clientId: "app",
      name: "App app",
      accessTokens: 2,
      refreshTokens: 2,
      consents: 1,
    });
    expect(await clientRows("app")).toEqual(NONE_LEFT);
    const { events } = await listAudit({ search: "Deleted web client" });
    expect(events[0].detail).toBe(
      "Deleted web client App app: 2 access tokens, 2 refresh tokens and 1 consent removed",
    );
    expect(await adminError(deleteDisabledClient("app", ADMIN, META))).toMatchObject({
      adminStatus: 404,
      message: "Client not found: app",
    });
  });

  it("refuses the MCP connector's client, even disabled, and points to setup", async () => {
    expect(MCP_CONNECTOR_CLIENT_ID).toBe(REMY_ID_MCP_CLIENT_ID);
    await clientWithGrants(REMY_ID_MCP_CLIENT_ID);
    await exec(fx.db, "UPDATE oauthClient SET disabled = 1");
    const error = await adminError(deleteDisabledClient(REMY_ID_MCP_CLIENT_ID, ADMIN, META));
    expect(error).toMatchObject({ adminStatus: 400 });
    expect(String(error)).toContain(removeCommand("mcp") ?? "missing");
    expect(clientDeleteBlocker({ clientId: REMY_ID_MCP_CLIENT_ID, disabled: true })).toContain(
      "bun run setup mcp -- --remove",
    );
    expect((await clientRows(REMY_ID_MCP_CLIENT_ID)).oauthClient).toBe(1);
  });

  it("setup.remove mcp still deletes the MCP client with its rows (same deleteClient)", async () => {
    await clientWithGrants(REMY_ID_MCP_CLIENT_ID);
    const context = asSession(ADMIN, fx.env);
    const removed = await call(router.setup.remove, { id: "mcp" }, { context });
    expect(removed).toMatchObject({
      id: "mcp",
      outcome: "removed",
      command: "bun run setup mcp -- --remove",
    });
    expect(await clientRows(REMY_ID_MCP_CLIENT_ID)).toEqual(NONE_LEFT);
    const { events } = await listAudit({ search: REMY_ID_MCP_CLIENT_ID });
    expect(events[0]).toMatchObject({
      action: "client.deleted",
      detail: "Removed the MCP connector client (setup remove)",
    });
    expect((await call(router.setup.remove, { id: "mcp" }, { context })).outcome).toBe("absent");
  });

  it("says what Delete does in one shared sentence", () => {
    expect(CLIENT_DELETE_EFFECT).toContain("tokens and consents");
    expect(CLIENT_DELETE_EFFECT).toContain("signed out");
    expect(CLIENT_DELETE_EFFECT).toContain("can't be undone");
    expect(CLIENT_DELETE_EFFECT).toContain("new client secret");
  });
});
