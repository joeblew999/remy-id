// Sign in with Apple through the REAL src/auth.ts (tests/auth-harness.ts) against the fake Apple:
// the web sign-in (Better Auth redeems Apple's code with a client secret minted from the key),
// revoking at Apple when the identity is deleted, and the notifications route under /api/auth.
// Better Auth's own Apple calls use the global fetch, so it is pointed at the fake for each test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { APPLE_AUTHORIZE_URL, resetAppleCachesForTests } from "../src/lib/apple";
import { addApp } from "../src/lib/app-registry";
import {
  deleteOwnIdentity,
  isUserDisabled,
  resetIdentityTablesForTests,
} from "../src/lib/identity-lifecycle";
import { resetSecurityEventTablesForTests } from "../src/lib/security-events";
import { BASE, Browser, authWorld, location } from "./auth-harness";
import { createFakeApple } from "./_fake-apple";

const mail = vi.hoisted(() => ({ sent: new Array<{ to: string; text: string }>() }));
vi.mock("void", () => ({ waitUntil: (promise: Promise<unknown>) => promise }));
vi.mock("void/email", () => ({
  sendEmail: async (message: { to: string; text: string }) => {
    mail.sent.push(message);
    return { ok: true };
  },
}));

const ADMIN = "admin@remy-id.test";
const SERVICES_ID = "net.example.remy-id";
const BUNDLE_ID = "net.example.placeholder";
const APPLE_SUB = "001234.0f9e8d7c6b5a.0042";
const RELAY = "k3x9@privaterelay.appleid.com";
const META = { ip: null, country: null, userAgent: null };
const CALLBACK = `${BASE}/api/auth/callback/apple`;

const SegmentSchema = z.record(z.string(), z.json());
const claimsOf = (jwt: string) =>
  SegmentSchema.parse(JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()));
const UrlBodySchema = z.object({ url: z.string() });

const realFetch = globalThis.fetch;

beforeEach(() => {
  resetAppleCachesForTests();
  resetSecurityEventTablesForTests();
  resetIdentityTablesForTests();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

async function appleWorld(options: { apple?: boolean } = {}) {
  const fake = await createFakeApple({ servicesId: SERVICES_ID, returnUrls: [CALLBACK] });
  fake.registerClient({ clientId: BUNDLE_ID, kind: "app" });
  globalThis.fetch = Object.assign(fake.asGlobalFetch(), { preconnect: realFetch.preconnect });
  const s = fake.settings();
  const w = await authWorld(
    ADMIN,
    options.apple === false
      ? {}
      : {
          APPLE_CLIENT_ID: s.servicesId,
          APPLE_TEAM_ID: s.teamId,
          APPLE_KEY_ID: s.keyId,
          APPLE_PRIVATE_KEY: s.privateKeyPem,
        },
  );
  // The bundle ID Apple may name as `aud` comes from the "add app" registry.
  await addApp(
    {
      db: w.db,
      env: w.env,
      actorEmail: ADMIN,
      meta: META,
      origin: BASE,
      redirects: { local: true },
    },
    {
      id: "placeholder",
      name: "Placeholder",
      native: { ios: { bundleId: BUNDLE_ID, apple: true } },
    },
  );
  return { fake, w, browser: new Browser(w, mail) };
}

/** "Continue with Apple" → Apple's form_post back → Better Auth's callback, as a browser does it. */
async function signInWithApple(t: Awaited<ReturnType<typeof appleWorld>>) {
  const start = await t.browser.postJson("/sign-in/social", {
    provider: "apple",
    callbackURL: "/account",
    disableRedirect: true,
  });
  expect(start.status).toBe(200);
  const authorize = new URL(UrlBodySchema.parse(await start.json()).url);
  const code = t.fake.issueCode({
    clientId: authorize.searchParams.get("client_id") ?? "",
    redirectUri: authorize.searchParams.get("redirect_uri") ?? "",
    sub: APPLE_SUB,
    email: RELAY,
    isPrivateEmail: true,
  });
  const posted = await t.browser.send("/callback/apple", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      state: authorize.searchParams.get("state") ?? "",
    }).toString(),
  });
  const back = location(posted);
  const done = await t.browser.send(`${back.pathname.replace(/^\/api\/auth/, "")}${back.search}`);
  return { authorize, done };
}

function userIdOf(t: Awaited<ReturnType<typeof appleWorld>>, email: string): string {
  return String(t.w.sqlite.prepare("SELECT id FROM user WHERE email = ?").get(email)?.id ?? "");
}

describe("Sign in with Apple through src/auth.ts", () => {
  it("web sign-in: the Services ID, a minted ES256 secret, and the refresh token kept for revoking", async () => {
    const t = await appleWorld();
    const { authorize, done } = await signInWithApple(t);

    expect(`${authorize.origin}${authorize.pathname}`).toBe(APPLE_AUTHORIZE_URL);
    expect(authorize.searchParams.get("client_id")).toBe(SERVICES_ID);
    expect(authorize.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(done.status).toBe(302);
    expect(location(done).pathname).toBe("/account");

    const token = t.fake.calls.find((c) => c.path === "/auth/token");
    expect(token?.form.client_id).toBe(SERVICES_ID);
    expect(claimsOf(token?.form.client_secret ?? "")).toMatchObject({
      iss: t.fake.teamId,
      sub: SERVICES_ID,
      aud: "https://appleid.apple.com",
    });
    const row = t.w.sqlite
      .prepare("SELECT accountId, refreshToken FROM account WHERE providerId = 'apple'")
      .get();
    expect(row?.accountId).toBe(APPLE_SUB);
    expect(t.fake.tokens.get(String(row?.refreshToken))?.kind).toBe("refresh_token");
  });

  it("a day later the same instance still sends Apple a live client secret (Void reuses instances)", async () => {
    // Void builds one Better Auth instance per origin and keeps it for the isolate's life (Void
    // 1.19+), longer than a minted secret lives (a day): src/auth.ts must renew what Better Auth reads.
    const t = await appleWorld();
    expect((await signInWithApple(t)).done.status).toBe(302);
    const later = Date.now() + 25 * 60 * 60 * 1000;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(later);
      t.fake.now = later;
      const { done } = await signInWithApple(t);
      expect(done.status).toBe(302);
      expect(location(done).pathname).toBe("/account");
      const calls = t.fake.calls.filter((c) => c.path === "/auth/token");
      const secret = claimsOf(calls.at(-1)?.form.client_secret ?? "");
      expect(Number(secret.exp) * 1000).toBeGreaterThan(later);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deleting the Remy ID revokes the Apple refresh token first (Apple requires it)", async () => {
    const t = await appleWorld();
    await signInWithApple(t);
    const userId = userIdOf(t, RELAY);
    const refresh = String(
      t.w.sqlite.prepare("SELECT refreshToken FROM account WHERE userId = ?").get(userId)
        ?.refreshToken,
    );

    const result = await deleteOwnIdentity(
      {
        db: t.w.db,
        env: t.w.env,
        signer: () => Promise.reject(new Error("no app knows this person")),
        defer: () => undefined,
        meta: META,
      },
      { userId, confirm: RELAY, sessionCreatedAt: Date.now() },
    );

    expect(result.providers).toEqual([
      { provider: "apple", label: "Apple", ok: true, error: null },
    ]);
    expect(t.fake.tokens.get(refresh)?.revoked).toBe(true);
    expect(userIdOf(t, RELAY)).toBe("");
  });

  it("POST /api/auth/apple/notifications: Apple's consent-revoked unlinks; a forged one is a 400", async () => {
    const t = await appleWorld();
    await signInWithApple(t);
    const userId = userIdOf(t, RELAY);
    const post = (body: string) =>
      t.w.auth.handler(
        new Request(`${BASE}/api/auth/apple/notifications`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );

    const forged = await t.fake.notification({
      type: "consent-revoked",
      sub: APPLE_SUB,
      aud: SERVICES_ID,
      forgeWithKid: t.fake.jwks().keys[0].kid,
    });
    expect((await post(forged.body)).status).toBe(400);
    expect(
      t.w.sqlite.prepare("SELECT COUNT(*) AS n FROM account WHERE userId = ?").get(userId)?.n,
    ).toBe(1);

    const genuine = await t.fake.notification({
      type: "consent-revoked",
      sub: APPLE_SUB,
      aud: SERVICES_ID,
    });
    const res = await post(genuine.body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, type: "consent-revoked" });
    expect(
      t.w.sqlite.prepare("SELECT COUNT(*) AS n FROM account WHERE userId = ?").get(userId)?.n,
    ).toBe(0);
    expect(await isUserDisabled(t.w.db, userId)).toBe(false);
    expect((await post(genuine.body)).status).toBe(200); // a replay is acknowledged, not re-applied
  });

  it("a bundle ID's notification is accepted; without Apple set up the route is a 404 and no button", async () => {
    const t = await appleWorld();
    await signInWithApple(t);
    const sent = await t.fake.notification({
      type: "account-delete",
      sub: APPLE_SUB,
      aud: BUNDLE_ID,
    });
    const res = await t.w.auth.handler(
      new Request(`${BASE}/api/auth/apple/notifications`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: sent.body,
      }),
    );
    expect(res.status).toBe(200);
    expect(await isUserDisabled(t.w.db, userIdOf(t, RELAY))).toBe(true);

    const off = await appleWorld({ apple: false });
    const none = await off.w.auth.handler(
      new Request(`${BASE}/api/auth/apple/notifications`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: sent.body,
      }),
    );
    expect(none.status).toBe(404);
    const start = await off.browser.postJson("/sign-in/social", {
      provider: "apple",
      callbackURL: "/account",
      disableRedirect: true,
    });
    expect(start.status).toBe(404);
  });
});
