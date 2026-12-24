// Self-service `account.*` procedures (src/contract/account.ts) behind /account: each answers for
// the caller's own session only, refuses a caller without one, checks the Origin of writes like
// every other router, and is never an MCP tool. Sessions are read and revoked over remy-id's
// production D1 schema on Void's local D1, so "own sessions only" is checked against real rows.
import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { router } from "../src/app/router";
import type { AccountCaller } from "../src/app/rpc";
import { ACCOUNT_CONTRACT_KEY } from "../src/contract/account";
import { contractProcedures, isExposedMcpTool } from "../src/lib/mcp-tools";
import { asAnonymous, asCaller, asSignedCli } from "./_callers";
import { exec, rows, setupTestEnv } from "./_env";

const ORIGIN = "http://localhost";

type CallableProcedure = Parameters<typeof call>[0];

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

const PROCEDURES = routerProcedures(router);

function procedure(path: string): CallableProcedure {
  const found = PROCEDURES.get(path);
  if (!found) {
    throw new Error(`No router procedure at ${path}`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- walked from the typed router
  return found as CallableProcedure;
}

const ACCOUNT_PATHS = contractProcedures()
  .filter((p) => p.path.split(".")[0] === ACCOUNT_CONTRACT_KEY)
  .map((p) => p.path);

/** Valid input per account procedure, so the guard (not validation) is what gets exercised. */
const SAMPLE_INPUT: Record<string, Record<string, string>> = {
  "account.me": {},
  "account.profile.update": { name: "Somchai" },
  "account.setLocale": { locale: "th" },
  "account.apps": {},
  "account.grants.list": {},
  "account.grants.revoke": { clientId: "x" },
  "account.sessions.list": {},
  "account.sessions.revoke": { sessionId: "s" },
  "account.sessions.revokeOthers": {},
  "account.delete": { confirm: "me@remy-id.test" },
  "account.methods.list": {},
  "account.methods.connect": { provider: "google" },
  "account.methods.disconnect": { methodId: "m" },
  "account.email.use": { methodId: "m" },
};
const WRITES = new Set([
  "account.profile.update",
  "account.setLocale",
  "account.grants.revoke",
  "account.sessions.revoke",
  "account.sessions.revokeOthers",
  "account.delete",
  "account.methods.connect",
  "account.methods.disconnect",
  "account.email.use",
]);

const ME: AccountCaller = {
  userId: "u-me",
  sessionId: "s-laptop",
  email: "me@remy-id.test",
  name: "Me",
  emailVerified: true,
};

const DAY = 86_400_000;

const fx = setupTestEnv({ ADMIN_EMAILS: "admin@remy-id.test" });

const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

async function world() {
  const db = fx.db;
  const now = Date.now();
  const user = (id: string, name: string, email: string) =>
    exec(
      db,
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
      id,
      name,
      email,
      now,
      now,
    );
  await user("u-me", "Me", "me@remy-id.test");
  await user("u-other", "Other", "other@remy-id.test");
  const session = (...values: Array<string | number | null>) =>
    exec(
      db,
      `INSERT INTO session (id, token, userId, createdAt, updatedAt, expiresAt, userAgent, ipAddress,
         city, region, country, network) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...values,
    );
  // This laptop, started in local dev: no place.
  await session(
    "s-laptop",
    "t1",
    "u-me",
    now - DAY,
    now - 60_000,
    now + DAY,
    MAC,
    "::1",
    null,
    null,
    null,
    null,
  );
  // A phone, signed in through Cloudflare in Bangkok, last active an hour ago.
  await session(
    "s-phone",
    "t2",
    "u-me",
    now - 3 * DAY,
    now - 3_600_000,
    now + DAY,
    IPHONE,
    "203.0.113.7",
    "Bangkok",
    "Bangkok",
    "TH",
    "AIS Fibre",
  );
  // Expired: not listed.
  await session(
    "s-old",
    "t3",
    "u-me",
    now - 40 * DAY,
    now - 31 * DAY,
    now - DAY,
    MAC,
    null,
    null,
    null,
    null,
    null,
  );
  // Someone else's session: never listed, never revocable by me.
  await session(
    "s-theirs",
    "t4",
    "u-other",
    now,
    now,
    now + DAY,
    MAC,
    null,
    "Paris",
    "Île-de-France",
    "FR",
    "Orange",
  );
  const env = fx.env;
  const context = (caller: AccountCaller, request?: Request) => asCaller(caller, env, request);
  const ids = async () =>
    (await rows(db, "SELECT id FROM session ORDER BY id")).map((r) => String(r.id));
  const names = async () =>
    Object.fromEntries(
      (await rows(db, 'SELECT id, name FROM "user" ORDER BY id')).map((r) => [
        String(r.id),
        String(r.name),
      ]),
    );
  const savedLocales = async () =>
    Object.fromEntries(
      (await rows(db, 'SELECT id, locale FROM "user" ORDER BY id')).map((r) => [
        String(r.id),
        r.locale === null ? null : String(r.locale),
      ]),
    );
  return { context, ids, names, savedLocales };
}

describe("account procedures are self-service", () => {
  it("has a sample input for every account procedure", () => {
    expect(Object.keys(SAMPLE_INPUT).sort()).toEqual([...ACCOUNT_PATHS].sort());
  });

  it("are never MCP tools", () => {
    for (const p of contractProcedures().filter((c) => ACCOUNT_PATHS.includes(c.path))) {
      expect(isExposedMcpTool(p.procedure), p.path).toBe(false);
    }
  });

  it("refuse a caller with no session (UNAUTHORIZED) before touching the database", async () => {
    // account.me answers anyone (who are you?); every other procedure needs a session.
    for (const path of ACCOUNT_PATHS.filter((p) => p !== "account.me")) {
      await expect(
        call(procedure(path), SAMPLE_INPUT[path], {
          context: asAnonymous(),
        }),
        path,
      ).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "Sign in required" });
      // The admin CLI's signed requests act as an admin but have no session: still refused.
      await expect(
        call(procedure(path), SAMPLE_INPUT[path], {
          context: asSignedCli({ ADMIN_EMAILS: "admin@remy-id.test" }),
        }),
        path,
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
  });

  it("refuse writes from a foreign Origin", async () => {
    const { context } = await world();
    for (const path of ACCOUNT_PATHS) {
      const request = new Request(`${ORIGIN}/api/rpc/${path.replaceAll(".", "/")}`, {
        method: "POST",
        headers: { origin: "https://evil.example" },
      });
      const result = call(procedure(path), SAMPLE_INPUT[path], { context: context(ME, request) });
      if (WRITES.has(path)) {
        await expect(result, path).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "Invalid origin",
        });
      } else {
        await expect(result, path).resolves.toBeDefined();
      }
    }
  });
});

describe("account.profile.update changes the caller's own name only", () => {
  it("saves the trimmed name on my row, never anyone else's", async () => {
    const { context, names } = await world();
    await expect(
      call(procedure("account.profile.update"), { name: "  Somchai  " }, { context: context(ME) }),
    ).resolves.toEqual({ ok: true, name: "Somchai" });
    expect(await names()).toEqual({ "u-me": "Somchai", "u-other": "Other" });
  });

  it("refuses an empty or too long name", async () => {
    const { context, names } = await world();
    for (const name of ["   ", "x".repeat(101)]) {
      await expect(
        call(procedure("account.profile.update"), { name }, { context: context(ME) }),
        JSON.stringify(name),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect((await names())["u-me"]).toBe("Me");
  });
});

describe("account.setLocale saves the caller's own language only (plans/languages.md)", () => {
  it("saves one of Remy ID's languages on my row, never anyone else's", async () => {
    const { context, savedLocales } = await world();
    await expect(
      call(procedure("account.setLocale"), { locale: "zh-TW" }, { context: context(ME) }),
    ).resolves.toEqual({ ok: true, locale: "zh-TW" });
    expect(await savedLocales()).toEqual({ "u-me": "zh-TW", "u-other": null });
  });

  it("refuses a language Remy ID does not have", async () => {
    const { context, savedLocales } = await world();
    for (const locale of ["he", "TH", "", "en-US"]) {
      await expect(
        call(procedure("account.setLocale"), { locale }, { context: context(ME) }),
        locale,
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect((await savedLocales())["u-me"]).toBeNull();
  });
});

describe("account.sessions acts on the caller's own sessions only", () => {
  it("lists my unexpired sessions, this device first, with device and place in words", async () => {
    const { context } = await world();
    const { sessions } = await call(
      procedure("account.sessions.list"),
      {},
      { context: context(ME) },
    );
    expect(sessions).toMatchObject([
      {
        id: "s-laptop",
        current: true,
        device: "Chrome on macOS",
        ipAddress: "::1",
        place: null,
        placeLabel: null,
      },
      {
        id: "s-phone",
        current: false,
        device: "Safari on iPhone",
        place: { city: "Bangkok", region: "Bangkok", country: "TH", network: "AIS Fibre" },
        placeLabel: "Bangkok, Thailand · AIS Fibre",
      },
    ]);
    expect(sessions).toHaveLength(2);
    // Session tokens never leave the Worker.
    expect(JSON.stringify(sessions)).not.toMatch(/"token"|"t[1-4]"/);
  });

  it("revokes one of my other devices, but not this one and never someone else's", async () => {
    const { context, ids } = await world();
    const revoke = (sessionId: string) =>
      call(procedure("account.sessions.revoke"), { sessionId }, { context: context(ME) });
    await expect(revoke("s-theirs")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(revoke("s-laptop")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(revoke("s-phone")).resolves.toEqual({ ok: true, sessionId: "s-phone" });
    await expect(revoke("s-phone")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await ids()).toEqual(["s-laptop", "s-old", "s-theirs"]);
  });

  it("signs out my other devices and keeps this one (and everyone else's)", async () => {
    const { context, ids } = await world();
    await expect(
      call(procedure("account.sessions.revokeOthers"), {}, { context: context(ME) }),
    ).resolves.toEqual({ ok: true, revoked: 2 });
    expect(await ids()).toEqual(["s-laptop", "s-theirs"]);
  });

  it("says who is calling: the session's user and scopes, or signed out with the caller's scopes", async () => {
    const { context } = await world();
    await expect(call(procedure("account.me"), {}, { context: context(ME) })).resolves.toEqual({
      signedIn: true,
      user: { id: "u-me", email: "me@remy-id.test", name: "Me", emailVerified: true },
      isAdmin: false,
      scopes: ["account:read", "account:write"],
    });
    await expect(call(procedure("account.me"), {}, { context: asAnonymous() })).resolves.toEqual({
      signedIn: false,
      isAdmin: false,
      user: null,
      scopes: [],
    });
    // No session (U6): signed out, with the admin scopes the signed CLI holds.
    const cli = await call(
      procedure("account.me"),
      {},
      {
        context: asSignedCli({ ADMIN_EMAILS: "admin@remy-id.test" }),
      },
    );
    expect(cli).toMatchObject({ signedIn: false, user: null });
    expect(cli.scopes).toContain("clients:write");
    expect(cli.scopes).not.toContain("account:read");
  });
});
