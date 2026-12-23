// Apple's server-to-server notifications end to end on the production schema (node:sqlite): a
// notification signed by the fake Apple goes through handleAppleNotification (verify, decide,
// unlink / sign out / disable through identity-lifecycle, audit). The Better Auth route itself is
// covered in tests/apple-auth.test.ts.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { appleJwks, resetAppleCachesForTests } from "../src/lib/apple";
import type { AppleNotificationType } from "../src/lib/apple";
import {
  APPLE_NOTICE_AUDIT_ACTION,
  APPLE_NOTIFICATIONS_PATH,
  handleAppleNotification,
} from "../src/lib/apple-notifications";
import { REMY_ID_APPLE_NOTIFICATIONS_URL, REMY_ID_ISSUER } from "../src/lib/setup-spec";
import { isUserDisabled, resetIdentityTablesForTests } from "../src/lib/identity-lifecycle";
import type { D1DatabaseLike } from "../src/lib/admin";
import { resetSecurityEventTablesForTests } from "../src/lib/security-events";
import { freshDb } from "./_d1";
import type { SqliteDatabase } from "./_d1";
import { createFakeApple } from "./_fake-apple";
import type { FakeApple } from "./_fake-apple";

const SERVICES_ID = "net.example.remy-id";
const BUNDLE_ID = "net.example.placeholder";
const META = { ip: null, country: null, userAgent: null };
const RELAY = "x7k2@privaterelay.appleid.com";
const STAFF = "staff@example.com";

interface World {
  fake: FakeApple;
  sqlite: SqliteDatabase;
  db: D1DatabaseLike;
  send: (
    type: AppleNotificationType | (string & {}),
    sub: string,
    extra?: { forge?: boolean },
  ) => ReturnType<typeof handleAppleNotification>;
}

async function world(): Promise<World> {
  const fake = await createFakeApple({ servicesId: SERVICES_ID });
  const { sqlite, db } = freshDb();
  const jwks = appleJwks({ fetch: fake.fetch, now: () => fake.now });
  return {
    fake,
    sqlite,
    db,
    async send(type, sub, extra = {}) {
      const sent = await fake.notification({
        type,
        sub,
        aud: SERVICES_ID,
        ...(extra.forge ? { forgeWithKid: fake.jwks().keys[0].kid } : null),
      });
      return handleAppleNotification(sent.body, {
        db,
        env: { ADMIN_EMAILS: STAFF },
        audiences: [SERVICES_ID, BUNDLE_ID],
        jwks,
        now: fake.now,
        meta: META,
        lifecycle: () => ({
          db,
          env: { ADMIN_EMAILS: STAFF },
          // No app ever saw these people, so no notice is signed.
          signer: () => Promise.reject(new Error("no app should be told in these tests")),
          defer: () => undefined,
          meta: META,
        }),
      });
    },
  };
}

function addPerson(
  sqlite: SqliteDatabase,
  id: string,
  email: string,
  appleSub: string,
  others: Array<string> = [],
) {
  const now = Date.now();
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    )
    .run(id, email, email, now, now);
  for (const [providerId, accountId] of [
    ["apple", appleSub],
    ...others.map((p) => [p, `${p}-${id}`]),
  ]) {
    sqlite
      .prepare(
        "INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(crypto.randomUUID(), accountId, providerId, id, now, now);
  }
  sqlite
    .prepare(
      "INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(crypto.randomUUID(), now + 86_400_000, crypto.randomUUID(), now, now, id);
}

const count = (sqlite: SqliteDatabase, sql: string, ...values: Array<string>) =>
  Number(sqlite.prepare(sql).get(...values)?.n ?? 0);
const appleLinks = (w: World, userId: string) =>
  count(
    w.sqlite,
    "SELECT COUNT(*) AS n FROM account WHERE userId = ? AND providerId = 'apple'",
    userId,
  );
const sessions = (w: World, userId: string) =>
  count(w.sqlite, "SELECT COUNT(*) AS n FROM session WHERE userId = ?", userId);
const users = (w: World, userId: string) =>
  count(w.sqlite, "SELECT COUNT(*) AS n FROM user WHERE id = ?", userId);
const audits = (w: World) =>
  w.sqlite
    .prepare("SELECT target, detail FROM audit_log WHERE action = ? ORDER BY rowid")
    .all(APPLE_NOTICE_AUDIT_ACTION)
    .map((row) => ({ target: String(row.target), detail: String(row.detail) }));
const disabled = (w: World, userId: string) => isUserDisabled(w.db, userId);

beforeEach(() => {
  resetAppleCachesForTests();
  resetIdentityTablesForTests();
  resetSecurityEventTablesForTests();
});

describe("Apple notifications", () => {
  it("the URL the Apple guide gives is the plugin's route under /api/auth", () => {
    expect(REMY_ID_APPLE_NOTIFICATIONS_URL).toBe(`${REMY_ID_ISSUER}${APPLE_NOTIFICATIONS_PATH}`);
    expect(REMY_ID_APPLE_NOTIFICATIONS_URL).toBe(
      "https://remy-id.ubuntusoftware.net/api/auth/apple/notifications",
    );
  });

  it("consent-revoked: unlinks Apple and signs the person out; the identity stays", async () => {
    const w = await world();
    addPerson(w.sqlite, "u1", RELAY, "apple-1");

    const outcome = await w.send("consent-revoked", "apple-1");

    expect(outcome).toMatchObject({ status: 200, handled: true, type: "consent-revoked" });
    expect([appleLinks(w, "u1"), sessions(w, "u1"), users(w, "u1")]).toEqual([0, 0, 1]);
    expect(await disabled(w, "u1")).toBe(false);
    expect(audits(w)).toEqual([
      expect.objectContaining({
        target: RELAY,
        detail: expect.stringContaining("unlinked Apple and signed out"),
      }),
    ]);
  });

  it("account-delete with Apple as the only way in: disabled (never deleted), signed out, unlinked", async () => {
    const w = await world();
    addPerson(w.sqlite, "u1", RELAY, "apple-1");

    const outcome = await w.send("account-delete", "apple-1");

    expect(outcome).toMatchObject({ status: 200, handled: true, disableRefused: null });
    expect(await disabled(w, "u1")).toBe(true);
    expect([appleLinks(w, "u1"), sessions(w, "u1"), users(w, "u1")]).toEqual([0, 0, 1]);
    expect(audits(w).at(-1)?.detail).toContain("disabled it (an admin can delete it)");
  });

  it("account-delete keeps a reachable identity enabled (real address, another provider, or staff)", async () => {
    const w = await world();
    addPerson(w.sqlite, "u1", "person@example.com", "apple-1");
    addPerson(w.sqlite, "u2", "y9@privaterelay.appleid.com", "apple-2", ["google"]);
    addPerson(w.sqlite, "u3", STAFF, "apple-3");

    for (const sub of ["apple-1", "apple-2", "apple-3"]) {
      expect(await w.send("account-delete", sub)).toMatchObject({ status: 200, handled: true });
    }
    for (const id of ["u1", "u2", "u3"]) {
      expect(await disabled(w, id)).toBe(false);
      expect([appleLinks(w, id), sessions(w, id), users(w, id)]).toEqual([0, 0, 1]);
    }
    expect(count(w.sqlite, "SELECT COUNT(*) AS n FROM account WHERE providerId = 'google'")).toBe(
      1,
    );
  });

  it("account-delete for someone already disabled: says so, still unlinks and signs out", async () => {
    const w = await world();
    addPerson(w.sqlite, "u1", RELAY, "apple-1");
    await w.send("account-delete", "apple-1");
    // A second Apple link (say from a phone) and a fresh session left over.
    addPerson(w.sqlite, "u2", "z@privaterelay.appleid.com", "apple-2");
    w.sqlite.prepare("UPDATE account SET userId = 'u1' WHERE accountId = 'apple-2'").run();
    w.sqlite.prepare("UPDATE session SET userId = 'u1' WHERE userId = 'u2'").run();

    const outcome = await w.send("account-delete", "apple-2");

    expect(outcome).toMatchObject({ status: 200, handled: true });
    expect(outcome.status === 200 && outcome.handled && outcome.disableRefused).toBeTruthy();
    expect([appleLinks(w, "u1"), sessions(w, "u1")]).toEqual([0, 0]);
  });

  it("email-disabled / email-enabled change nothing but the audit log", async () => {
    const w = await world();
    addPerson(w.sqlite, "u1", RELAY, "apple-1");
    await w.send("email-disabled", "apple-1");
    await w.send("email-enabled", "apple-1");
    expect([appleLinks(w, "u1"), sessions(w, "u1")]).toEqual([1, 1]);
    expect(audits(w).map((a) => a.detail)).toEqual([
      expect.stringContaining("won't arrive"),
      expect.stringContaining("forwards email"),
    ]);
  });

  it("an Apple user Remy ID doesn't know is acknowledged and audited", async () => {
    const w = await world();
    expect(await w.send("consent-revoked", "apple-nobody")).toMatchObject({
      status: 200,
      handled: true,
    });
    expect(audits(w)).toEqual([
      { target: "apple:apple-nobody", detail: expect.stringContaining("no Remy ID") },
    ]);
  });

  it("a forged notification is refused (400) and changes nothing; an unknown type gets 200", async () => {
    const w = await world();
    addPerson(w.sqlite, "u1", RELAY, "apple-1");
    expect(await w.send("account-delete", "apple-1", { forge: true })).toMatchObject({
      status: 400,
      reason: "bad_signature",
    });
    expect([appleLinks(w, "u1"), sessions(w, "u1")]).toEqual([1, 1]);
    expect(audits(w)).toEqual([]);

    expect(await w.send("something-new", "apple-1")).toMatchObject({
      status: 200,
      handled: false,
      reason: "unsupported_event",
    });
    expect([appleLinks(w, "u1"), sessions(w, "u1")]).toEqual([1, 1]);
  });
});
