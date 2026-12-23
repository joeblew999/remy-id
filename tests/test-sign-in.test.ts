// Test sign-in (plans/remy-sport-on-remy-id.md N2; src/lib/test-sign-in.ts): on a production Remy ID
// a test identity (a `.test` address that isn't staff) signs in with the published code, without
// email or Turnstile, and only apps with test sign-in on give it a code or tokens. Staff are never
// test identities; a local Remy ID changes nothing. Runs remy-id's real Better Auth config.
import { call } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { router } from "../src/app/router";
import { RegisterClientInputSchema } from "../src/contract/admin";
import { listClients, registerClient } from "../src/lib/clients";
import { REMY_ID_ORIGINS } from "../src/lib/setup-spec";
import { TEST_SIGN_IN_CODE, isTestIdentity } from "../src/lib/test-sign-in";
import { listUsers } from "../src/lib/users";
import { asSignedCli } from "./_callers";
import { d1 as testD1, freshSqlite as freshTestSqlite } from "./_d1";
import {
  Browser,
  authWorld,
  authorizePath,
  insertClient,
  location,
  pkce,
  redeem,
} from "./auth-harness";
import type { AuthWorld, Client, Mailbox } from "./auth-harness";

const mail = vi.hoisted((): Mailbox => ({ sent: [] }));
vi.mock("void", () => ({ waitUntil: (promise: Promise<unknown>) => promise }));
vi.mock("void/email", () => ({
  sendEmail: async (message: { to: string; text: string }) => {
    mail.sent.push(message);
    return { ok: true };
  },
}));

const STAFF = "admin@remy-id.test";
const TESTER = "player-1@remysport.test";
const REAL = "pat@example.com";
const PRODUCTION = REMY_ID_ORIGINS[0];
const META = { ip: null, country: null, userAgent: null };

/** A production Remy ID (Turnstile on if asked), an app with test sign-in and one without. */
async function production(turnstile = false, testSignIn = true) {
  const extra: Record<string, string> = {
    ...(turnstile ? { TURNSTILE_SECRET_KEY: "turnstile-secret" } : null),
    // Dormant unless the Worker sets TEST_SIGN_IN=on (src/auth.ts).
    ...(testSignIn ? { TEST_SIGN_IN: "on" } : null),
  };
  const w = await authWorld(STAFF, extra, PRODUCTION);
  const staging = await insertClient(w.sqlite, "remy-sport-staging");
  const other = await insertClient(w.sqlite, "remy-workforce");
  await call(
    router.clients.update,
    { clientId: staging.clientId, testSignIn: true },
    { context: asSignedCli({ ADMIN_EMAILS: STAFF, DB: w.db }) },
  );
  return { w, staging, other };
}

/** The email-code sign-in as /sign-in does it, with whatever code the caller has. */
async function signInWithCode(browser: Browser, email: string, otp: string): Promise<Response> {
  mail.sent.length = 0;
  const sent = await browser.postJson("/email-otp/send-verification-otp", {
    email,
    type: "sign-in",
  });
  expect(sent.status).toBe(200);
  return browser.postJson("/sign-in/email-otp", { email, otp });
}

async function testerBrowser(w: AuthWorld): Promise<Browser> {
  const browser = new Browser(w, mail);
  expect((await signInWithCode(browser, TESTER, TEST_SIGN_IN_CODE)).status).toBe(200);
  return browser;
}

function audits(w: AuthWorld, action: string): Array<{ target: string; detail: string }> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the audit_log columns read here
  return w.sqlite
    .prepare("SELECT target, detail FROM audit_log WHERE action = ? ORDER BY createdAt")
    .all(action) as Array<{ target: string; detail: string }>;
}

describe("who is a test identity", () => {
  it("a .test address that is not staff", () => {
    const env = { ADMIN_EMAILS: `${STAFF}, boss@example.com` };
    expect(isTestIdentity(TESTER, env)).toBe(true);
    expect(isTestIdentity(" Player-1@RemySport.TEST ", env)).toBe(true);
    expect(isTestIdentity(STAFF, env)).toBe(false);
    expect(isTestIdentity(REAL, env)).toBe(false);
    expect(isTestIdentity("someone@test.example.com", env)).toBe(false);
    expect(isTestIdentity("not-an-address", env)).toBe(false);
  });
});

describe("on a production Remy ID", () => {
  it("a test identity gets no email and no Turnstile check, and signs in with the published code", async () => {
    const { w } = await production(true);
    const browser = new Browser(w, mail);
    // No x-turnstile-token header, Turnstile on: a real address is refused, a test identity is not.
    const real = await browser.postJson("/email-otp/send-verification-otp", {
      email: REAL,
      type: "sign-in",
    });
    expect(real.status).toBe(400);
    const res = await signInWithCode(browser, TESTER, TEST_SIGN_IN_CODE);
    expect(res.status).toBe(200);
    expect(mail.sent).toEqual([]);
    expect(audits(w, "auth.sign_in").map((row) => row.detail)).toEqual([
      "Signed in with the test code (test identity)",
    ]);
  });

  it("any other code is wrong for a test identity", async () => {
    const { w } = await production();
    const res = await signInWithCode(new Browser(w, mail), TESTER, "123456");
    expect(res.status).toBe(400);
  });

  it("an app with test sign-in gives the test identity a code and tokens", async () => {
    const { w, staging } = await production();
    const browser = await testerBrowser(w);
    const p = pkce();
    const res = await browser.send(authorizePath(staging, p));
    expect(res.status).toBe(302);
    const code = location(res).searchParams.get("code");
    expect(code).toBeTruthy();
    expect((await redeem(w, staging, code ?? "", p)).status).toBe(200);
  });

  it("the whole path a staging test drives: authorize → /sign-in → test code → back with a code", async () => {
    const { w, staging, other } = await production();
    const resumeAfterSignIn = async (client: Client): Promise<URL> => {
      const browser = new Browser(w, mail);
      const landed = location(await browser.send(authorizePath(client, pkce())));
      expect(landed.pathname).toBe("/sign-in");
      await browser.postJson("/email-otp/send-verification-otp", {
        email: TESTER,
        type: "sign-in",
      });
      const res = await browser.postJson("/sign-in/email-otp", {
        email: TESTER,
        otp: TEST_SIGN_IN_CODE,
        oauth_query: landed.search.slice(1),
      });
      expect(res.status).toBe(200);
      const body: unknown = await res.json();
      return new URL(
        typeof body === "object" && body !== null && "url" in body ? String(body.url) : "",
      );
    };
    const toStaging = await resumeAfterSignIn(staging);
    expect(toStaging.origin + toStaging.pathname).toBe(staging.redirectUri);
    expect(toStaging.searchParams.get("code")).toBeTruthy();
    const toOther = await resumeAfterSignIn(other);
    expect(toOther.origin + toOther.pathname).toBe(other.redirectUri);
    expect(toOther.searchParams.get("error")).toBe("access_denied");
    expect(toOther.searchParams.has("code")).toBe(false);
  });

  it("every other app sends the test identity back with access_denied, and audits it", async () => {
    const { w, other } = await production();
    const browser = await testerBrowser(w);
    const res = await browser.send(authorizePath(other, pkce()));
    expect(res.status).toBe(302);
    const back = location(res);
    expect(back.origin + back.pathname).toBe(other.redirectUri);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.has("code")).toBe(false);
    expect(audits(w, "auth.access_denied")).toEqual([
      {
        target: other.clientId,
        detail: "Blocked a test identity: the app has no test sign-in",
      },
    ]);
  });

  it("a code issued while test sign-in was on is refused once it is off", async () => {
    const { w, staging } = await production();
    const browser = await testerBrowser(w);
    const p = pkce();
    const code = location(await browser.send(authorizePath(staging, p))).searchParams.get("code");
    await call(
      router.clients.update,
      { clientId: staging.clientId, testSignIn: false },
      { context: asSignedCli({ ADMIN_EMAILS: STAFF, DB: w.db }) },
    );
    const res = await redeem(w, staging, code ?? "", p);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("staff are never test identities: a .test staff address gets an emailed code, not the published one", async () => {
    const { w, other } = await production();
    const browser = new Browser(w, mail);
    expect((await signInWithCode(browser, STAFF, TEST_SIGN_IN_CODE)).status).toBe(400);
    const res = await browser.signIn(STAFF);
    expect(res.status).toBe(200);
    expect(mail.sent.map((m) => m.to)).toEqual([STAFF]);
    // And no app refuses staff for being a .test address.
    const code = location(await browser.send(authorizePath(other, pkce()))).searchParams.get(
      "code",
    );
    expect(code).toBeTruthy();
  });

  it("people with real addresses are not affected", async () => {
    const { w, other } = await production();
    const browser = new Browser(w, mail);
    const res = await browser.signIn(REAL);
    expect(res.status).toBe(200);
    expect(
      location(await browser.send(authorizePath(other, pkce()))).searchParams.get("code"),
    ).toBeTruthy();
  });
});

describe("on a production Remy ID without TEST_SIGN_IN=on (the default)", () => {
  it("a .test address gets no published code: its code is emailed like anyone's", async () => {
    const { w } = await production(false, false);
    const res = await signInWithCode(
      new Browser(w, mail),
      "player-1@remysport.test",
      TEST_SIGN_IN_CODE,
    );
    expect(res.ok).toBe(false);
    expect(mail.sent.some((m) => m.to === "player-1@remysport.test")).toBe(true);
  });
});

describe("on a local Remy ID nothing changes", () => {
  it("a .test address gets its code by email (Void's inbox), and every app accepts it", async () => {
    const w = await authWorld(STAFF);
    const app: Client = await insertClient(w.sqlite, "remy-workforce");
    const browser = new Browser(w, mail);
    expect((await signInWithCode(browser, TESTER, TEST_SIGN_IN_CODE)).status).toBe(400);
    const res = await browser.signIn(TESTER);
    expect(res.status).toBe(200);
    expect(mail.sent.map((m) => m.to)).toEqual([TESTER]);
    expect(
      location(await browser.send(authorizePath(app, pkce()))).searchParams.get("code"),
    ).toBeTruthy();
  });
});

function staffEnv(db: ReturnType<typeof testD1>) {
  return { ADMIN_EMAILS: STAFF, DB: db };
}

describe("the switch (clients.register / clients.update, CLI and Web)", () => {
  it("is off on create, kept on re-sync, changed only when sent, and audited", async () => {
    const db = testD1(freshTestSqlite());
    const input = RegisterClientInputSchema.parse({
      clientId: "remy-sport-staging",
      name: "Remy Sport (staging)",
      redirectUris: ["https://staging.remysport.example/api/auth/callback/remy-id"],
    });
    await registerClient(db, input, STAFF, META);
    const testSignInOf = async () =>
      (await listClients(db)).clients.find((c) => c.clientId === "remy-sport-staging")?.testSignIn;
    expect(await testSignInOf()).toBe(false);
    const updated = await call(
      router.clients.update,
      { clientId: "remy-sport-staging", testSignIn: true },
      { context: asSignedCli(staffEnv(db)) },
    );
    expect(updated.client.testSignIn).toBe(true);
    await registerClient(db, input, STAFF, META);
    expect(await testSignInOf()).toBe(true);
    await registerClient(db, { ...input, testSignIn: false }, STAFF, META);
    expect(await testSignInOf()).toBe(false);
    const rows = await db
      .prepare("SELECT action, detail FROM audit_log WHERE target = ? ORDER BY createdAt")
      .bind("remy-sport-staging")
      .all<{ action: string; detail: string }>();
    expect(rows.results).toEqual(
      expect.arrayContaining([
        {
          action: "client.policy_updated",
          detail: "Remy Sport (staging) test sign-in on",
        },
        {
          action: "client.updated",
          detail: "Synced web metadata for Remy Sport (staging); test sign-in off",
        },
      ]),
    );
  });

  it("is refused on service clients", async () => {
    const db = testD1(freshTestSqlite());
    await registerClient(
      db,
      RegisterClientInputSchema.parse({
        clientId: "sync-worker",
        name: "Sync worker",
        applicationType: "service",
        clientCredentialsScopes: ["workforce:sync"],
      }),
      STAFF,
      META,
    );
    await expect(
      call(
        router.clients.update,
        { clientId: "sync-worker", testSignIn: true },
        { context: asSignedCli(staffEnv(db)) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("users.list marks test identities, never staff", async () => {
    const db = testD1(freshTestSqlite());
    const now = Date.now();
    for (const email of [STAFF, TESTER, REAL]) {
      await db
        .prepare(
          "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
        )
        .bind(`u-${email}`, email, email, now, now)
        .run();
    }
    const { users } = await listUsers(db, { ADMIN_EMAILS: STAFF });
    expect(Object.fromEntries(users.map((u) => [u.email, u.testIdentity]))).toEqual({
      [STAFF]: false,
      [TESTER]: true,
      [REAL]: false,
    });
  });
});
