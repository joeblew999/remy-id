// The "add app" item through the oRPC procedures (src/contract/apps.ts) on the production schema:
// what apps.add creates, apps.remove takes away; idempotent adds, unique identities, cheap id
// changes, and the client side staying in step (clients.register keeps the grant, clients.delete
// leaves the app showing the client as missing). Plus `bun run setup app` argument parsing.
import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { parseAppCommand } from "../cli/app-args";
import { router } from "../src/app/router";
import { TOKEN_EXCHANGE_GRANT, registryAppleBundleIds } from "../src/lib/app-registry";
import { resetSecurityEventTablesForTests } from "../src/lib/security-events";
import { asSession } from "./_callers";
import { d1, freshSqlite } from "./_d1";

const ADMIN = "admin@remy-id.test";
const BUNDLE = "net.ubuntusoftware.remyid.example";
const NO_APPLE =
  "Native Sign in with Apple is on, but Sign in with Apple isn't set up on Remy ID (bun run setup apple).";

beforeEach(() => {
  resetSecurityEventTablesForTests();
});

function world() {
  const sqlite = freshSqlite();
  const db = d1(sqlite);
  const env = { ADMIN_EMAILS: ADMIN, DB: db, BETTER_AUTH_SECRET: "apps-test-secret-0123456789" };
  const request = new Request("http://localhost:5174/api/rpc/apps/add", { method: "POST" });
  const rpc = createRouterClient(router, { context: asSession(ADMIN, env, { request }) });
  const rows = <T>(sql: string, ...values: Array<string>) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test reads its own rows
    sqlite.prepare(sql).all(...values) as Array<T>;
  return { db, env, rpc, rows };
}

const EXAMPLE = {
  id: "example",
  name: "Remy ID Example",
  native: {
    ios: { bundleId: BUNDLE },
    android: { packageName: BUNDLE },
    desktop: { loopback: true },
  },
};

describe("apps.add / apps.list", () => {
  it("creates the native client with derived redirects and the grant, and answers with the config", async () => {
    const t = world();
    const added = await t.rpc.apps.add(EXAMPLE);
    expect(added.outcome).toBe("created");
    expect(added.app.nativeClientId).toBe("example-app");
    expect(added.app.redirectUris).toEqual([
      `${BUNDLE}:/oauth/callback`,
      "http://127.0.0.1/callback",
    ]);
    expect(added.app.grantTypes).toContain(TOKEN_EXCHANGE_GRANT);
    expect(added.app.appleAudiences).toEqual([BUNDLE]);
    expect(added.config).toMatchObject({ clientId: "example-app", nativeApple: true });
    expect(JSON.parse(added.config.tauriConf)).toMatchObject({
      "remy-id": { clientId: "example-app", nativeApple: true },
    });
    expect(added.steps.map((s) => s.id)).toContain("app-apple-app-id");
    expect(added.webClientSecret).toBeNull();

    const [client] = t.rows<{ grantTypes: string }>(
      "SELECT grantTypes FROM oauthClient WHERE clientId = 'example-app'",
    );
    expect(JSON.parse(client.grantTypes)).toEqual([
      "authorization_code",
      "refresh_token",
      TOKEN_EXCHANGE_GRANT,
    ]);
    expect(await registryAppleBundleIds(t.db)).toEqual([BUNDLE]);
    const { apps } = await t.rpc.apps.list({});
    // Remy ID has no Apple key in this world: the app says so (bun run setup apple).
    expect(apps.map((a) => [a.id, a.problems])).toEqual([["example", [NO_APPLE]]]);
    expect(t.rows("SELECT action FROM audit_log WHERE action = 'app.added'")).toHaveLength(1);
  });

  it("is idempotent, and refuses a bundle id or package another app has", async () => {
    const t = world();
    await t.rpc.apps.add(EXAMPLE);
    expect((await t.rpc.apps.add(EXAMPLE)).outcome).toBe("updated");
    expect(t.rows("SELECT clientId FROM oauthClient")).toHaveLength(1);
    await expect(
      t.rpc.apps.add({ id: "other", name: "Other", native: { ios: { bundleId: BUNDLE } } }),
    ).rejects.toMatchObject({ message: expect.stringContaining(BUNDLE) });
    await expect(
      t.rpc.apps.add({ id: "bad", name: "Bad", native: { ios: { bundleId: "nodots" } } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("apps.update changes the bundle id cheaply (same client, new redirect); clients.register keeps the grant", async () => {
    const t = world();
    await t.rpc.apps.add(EXAMPLE);
    const next = "net.ubuntusoftware.remyid.example2";
    const updated = await t.rpc.apps.update({ id: "example", ios: { bundleId: next } });
    expect(updated.app.redirectUris[0]).toBe(`${next}:/oauth/callback`);
    expect(updated.app.nativeClientId).toBe("example-app");
    expect(await registryAppleBundleIds(t.db)).toEqual([next]);

    // A re-sync through clients.register (as `bun run register:client` would) keeps the grant.
    await t.rpc.clients.register({
      clientId: "example-app",
      name: "Remy ID Example",
      applicationType: "native",
      redirectUris: updated.app.redirectUris,
    });
    const [client] = t.rows<{ grantTypes: string }>(
      "SELECT grantTypes FROM oauthClient WHERE clientId = 'example-app'",
    );
    expect(JSON.parse(client.grantTypes)).toContain(TOKEN_EXCHANGE_GRANT);
    expect((await t.rpc.apps.list({})).apps[0].problems).toEqual([NO_APPLE]);
    // A client changed by hand shows as drifted, with the command that sets it again.
    await t.rpc.clients.register({
      clientId: "example-app",
      name: "Remy ID Example",
      applicationType: "native",
      redirectUris: ["http://127.0.0.1/callback"],
    });
    expect((await t.rpc.apps.list({})).apps[0].problems[0]).toContain(
      "bun run setup app add example",
    );
  });
});

describe("apps.remove", () => {
  it("is refused while a client is enabled, then removes everything apps.add created", async () => {
    const t = world();
    await t.rpc.apps.add(EXAMPLE);
    await expect(t.rpc.apps.remove({ id: "example" })).rejects.toMatchObject({
      message: expect.stringContaining("Disable"),
    });
    await t.rpc.clients.update({ clientId: "example-app", disabled: true });
    const removed = await t.rpc.apps.remove({ id: "example" });
    expect(removed.clients.map((c) => c.clientId)).toEqual(["example-app"]);
    expect(removed.steps.map((s) => s.id)).toContain("app-apple-off");
    for (const table of ["app", "app_platform", "oauthClient"]) {
      expect(t.rows(`SELECT * FROM ${table}`), table).toHaveLength(0);
    }
    expect(await registryAppleBundleIds(t.db)).toEqual([]);
    expect(t.rows("SELECT action FROM audit_log WHERE action = 'app.removed'")).toHaveLength(1);
    // And it can be added again from a clean slate.
    expect((await t.rpc.apps.add(EXAMPLE)).outcome).toBe("created");
  });

  it("clients.delete leaves the app showing its client as missing; apps.add registers it again", async () => {
    const t = world();
    await t.rpc.apps.add(EXAMPLE);
    await t.rpc.clients.update({ clientId: "example-app", disabled: true });
    await t.rpc.clients.delete({ clientId: "example-app" });
    const [app] = (await t.rpc.apps.list({})).apps;
    expect(app.nativeClientId).toBeNull();
    expect((await t.rpc.apps.add(EXAMPLE)).app.clients[0]).toMatchObject({
      clientId: "example-app",
      state: "ok",
    });
  });
});

describe("bun run setup app (argument parsing)", () => {
  it("builds apps.add input from flags, with Apple on by default", () => {
    expect(
      parseAppCommand([
        "add",
        "example",
        "--name",
        "Remy ID Example",
        "--ios",
        BUNDLE,
        "--android",
        BUNDLE,
        "--desktop-loopback",
      ]),
    ).toEqual({
      kind: "add",
      walk: true,
      input: {
        id: "example",
        name: "Remy ID Example",
        native: {
          ios: { bundleId: BUNDLE, apple: true },
          android: { packageName: BUNDLE, googleClientIds: [], certSha1s: [] },
          desktop: { loopback: true },
        },
      },
    });
  });

  it("update: only what is given; --no-ios removes the platform", () => {
    expect(parseAppCommand(["update", "example", "--no-ios", "--name", "New"])).toEqual({
      kind: "update",
      walk: true,
      input: { id: "example", name: "New", ios: null },
    });
  });

  it("refuses what it can't use, naming it", () => {
    expect(parseAppCommand(["add", "Example", "--name", "x"])).toMatchObject({ kind: "help" });
    expect(parseAppCommand(["add", "example"])).toMatchObject({
      kind: "help",
      problem: "add needs --name <name>.",
    });
    expect(parseAppCommand(["remove", "example", "--force"])).toMatchObject({
      kind: "help",
      problem: "Unknown flag --force.",
    });
    expect(parseAppCommand(["update", "example"])).toMatchObject({
      kind: "help",
      problem: "update needs at least one change.",
    });
    expect(parseAppCommand(["remove", "example", "--yes"])).toEqual({
      kind: "remove",
      id: "example",
      yes: true,
      walk: true,
    });
  });
});
