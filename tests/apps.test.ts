// The "add app" item through the oRPC procedures (src/contract/apps.ts) on the production schema:
// what apps.add creates, apps.remove takes away; idempotent adds, unique identities, cheap id
// changes, and the client side staying in step (clients.register keeps the grant, clients.delete
// leaves the app showing the client as missing). Plus `bun run setup app` argument parsing.
import { createRouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { parseAppCommand } from "../cli/app-args";
import { router } from "../src/app/router";
import { TOKEN_EXCHANGE_GRANT, registryAppleBundleIds } from "../src/lib/app-registry";
import { staffClaimFor } from "../src/lib/staff-claim";
import { asSession } from "./_callers";
import { rows, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const BUNDLE = "net.ubuntusoftware.remyid.example";
const NO_APPLE =
  "Native Sign in with Apple is on, but Sign in with Apple isn't set up on Remy ID (bun run setup apple).";

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });

function world() {
  const { db, env } = fx;
  const request = new Request("http://localhost:5174/api/rpc/apps/add", {
    method: "POST",
    headers: { origin: "http://localhost:5174" },
  });
  const rpc = createRouterClient(router, { context: asSession(ADMIN, env, { request }) });
  return { db, env, rpc, rows: <T>(query: string) => rows<T>(db, query) };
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

    const [client] = await t.rows<{ grantTypes: string }>(
      "SELECT grantTypes FROM oauthClient WHERE clientId = 'example-app'",
    );
    expect(JSON.parse(client.grantTypes)).toEqual([
      "authorization_code",
      "refresh_token",
      TOKEN_EXCHANGE_GRANT,
    ]);
    expect(await registryAppleBundleIds()).toEqual([BUNDLE]);
    const { apps } = await t.rpc.apps.list({});
    // Remy ID has no Apple key in this world: the app says so (bun run setup apple).
    expect(apps.map((a) => [a.id, a.problems])).toEqual([["example", [NO_APPLE]]]);
    expect(await t.rows("SELECT action FROM audit_log WHERE action = 'app.added'")).toHaveLength(1);
  });

  it("is idempotent, and refuses a bundle id or package another app has", async () => {
    const t = world();
    await t.rpc.apps.add(EXAMPLE);
    expect((await t.rpc.apps.add(EXAMPLE)).outcome).toBe("updated");
    expect(await t.rows("SELECT clientId FROM oauthClient")).toHaveLength(1);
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
    expect(await registryAppleBundleIds()).toEqual([next]);

    // A re-sync through clients.register (as `bun run register:client` would) keeps the grant.
    await t.rpc.clients.register({
      clientId: "example-app",
      name: "Remy ID Example",
      applicationType: "native",
      redirectUris: updated.app.redirectUris,
    });
    const [client] = await t.rows<{ grantTypes: string }>(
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

/** Each client's stored first-party flag, by client id. */
async function firstPartyFlags(t: ReturnType<typeof world>) {
  const found = await t.rows<{ clientId: string; firstParty: number }>(
    "SELECT clientId, firstParty FROM client_policy ORDER BY clientId",
  );
  return Object.fromEntries(found.map((row) => [row.clientId, row.firstParty]));
}

describe("apps.add / apps.update: first party", () => {
  const WITH_WEB = { ...EXAMPLE, web: { redirectUris: ["https://example.test/callback"] } };

  it("starts off, like any new client: no staff claim", async () => {
    const t = world();
    const added = await t.rpc.apps.add(WITH_WEB);
    expect(added.app.firstParty).toBe(false);
    expect(added.app.clients.map((c) => [c.clientId, c.firstParty])).toEqual([
      ["example-app", false],
      ["example", false],
    ]);
    expect(await staffClaimFor("example-app", ADMIN, t.env)).toEqual({});
    expect(await staffClaimFor("example", ADMIN, t.env)).toEqual({});
  });

  it("marks every client of the app when staff say so, and keeps it when a later add omits it", async () => {
    const t = world();
    const added = await t.rpc.apps.add({ ...WITH_WEB, firstParty: true });
    expect(added.app.firstParty).toBe(true);
    expect(added.app.clients.every((c) => c.firstParty)).toBe(true);
    expect(await firstPartyFlags(t)).toEqual({ example: 1, "example-app": 1 });
    expect(await staffClaimFor("example-app", ADMIN, t.env)).toEqual({ staff: true });
    expect(await staffClaimFor("example", "someone@remy-id.test", t.env)).toEqual({
      staff: false,
    });
    const [audit] = await t.rows<{ detail: string }>(
      "SELECT detail FROM audit_log WHERE action = 'app.added'",
    );
    expect(audit.detail).toContain("first party on for example-app, example");

    // Adding it again without the choice leaves it as it is.
    expect((await t.rpc.apps.add(EXAMPLE)).app.firstParty).toBe(true);
  });

  it("apps.update turns it off and on for every client, the web client added elsewhere too", async () => {
    const t = world();
    await t.rpc.apps.add({ ...WITH_WEB, firstParty: true });
    const off = await t.rpc.apps.update({ id: "example", firstParty: false });
    expect(off.app.firstParty).toBe(false);
    expect(await firstPartyFlags(t)).toEqual({ example: 0, "example-app": 0 });
    expect(await staffClaimFor("example", ADMIN, t.env)).toEqual({});
    const details = await t.rows<{ detail: string }>(
      "SELECT detail FROM audit_log WHERE action = 'app.updated'",
    );
    expect(details.map((row) => row.detail).join("\n")).toContain(
      "first party off for example-app, example",
    );

    // A client marked by hand on /admin/clients shows on its own; the app as a whole is not.
    await t.rpc.clients.update({ clientId: "example-app", firstParty: true });
    const mixed = (await t.rpc.apps.list({})).apps[0];
    expect(mixed.firstParty).toBe(false);
    expect(mixed.clients.find((c) => c.clientId === "example-app")?.firstParty).toBe(true);

    const on = await t.rpc.apps.update({ id: "example", firstParty: true });
    expect(on.app.firstParty).toBe(true);
    expect(await firstPartyFlags(t)).toEqual({ example: 1, "example-app": 1 });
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
      expect(await t.rows(`SELECT * FROM ${table}`), table).toHaveLength(0);
    }
    expect(await registryAppleBundleIds()).toEqual([]);
    expect(await t.rows("SELECT action FROM audit_log WHERE action = 'app.removed'")).toHaveLength(
      1,
    );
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

  it("--first-party on add and update, --not-first-party on update; never both", () => {
    expect(
      parseAppCommand([
        "add",
        "example",
        "--name",
        "Example",
        "--desktop-loopback",
        "--first-party",
      ]),
    ).toEqual({
      kind: "add",
      walk: true,
      input: {
        id: "example",
        name: "Example",
        native: { desktop: { loopback: true } },
        firstParty: true,
      },
    });
    expect(parseAppCommand(["add", "example", "--name", "Example"])).toMatchObject({
      input: { id: "example", name: "Example", native: {} },
    });
    expect(parseAppCommand(["update", "example", "--not-first-party"])).toEqual({
      kind: "update",
      walk: true,
      input: { id: "example", firstParty: false },
    });
    expect(parseAppCommand(["update", "example", "--first-party"])).toMatchObject({
      input: { id: "example", firstParty: true },
    });
    expect(
      parseAppCommand(["update", "example", "--first-party", "--not-first-party"]),
    ).toMatchObject({
      kind: "help",
      problem: "Choose one of --first-party and --not-first-party.",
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
