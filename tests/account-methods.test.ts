// One person, several sign-in methods (plans/mobile-sign-in.md): account.methods.* and
// account.email.use through the REAL src/auth.ts (tests/auth-harness.ts), with the fake Google and
// the fake Apple standing in for the providers' web sign-in. Connecting goes through the oRPC
// procedure (Better Auth's linkSocial called server side) and the provider's callback, as /account
// does it; the HTTP /link-social and /unlink-account are off.
import { call } from "@orpc/server";
import { base64url } from "jose";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { accountAuthPort } from "../server/app/account-auth";
import { router } from "../server/app/router";
import type { RpcContext } from "../server/app/rpc";
import {
  LAST_WAY_IN_MESSAGE,
  RELAY_NEEDS_APPLE_MESSAGE,
  STALE_DISCONNECT_MESSAGE,
} from "../server/lib/account/account-methods";
import { resetAppleCachesForTests } from "../server/lib/auth/apple";
import { disableUser } from "../server/lib/account/identity-lifecycle";
import { setClientEventsUri, setSignerFromAuth } from "../server/lib/auth/security-events";
import { securityEventUri } from "../server/lib/auth/security-event-types";
import { setEmailOtpEnabled } from "../server/lib/setup/settings";
import { asSignedCli } from "./_callers";
import { exec, row, rows, setupTestEnv } from "./_env";
import {
  BASE,
  Browser,
  ISSUER,
  Mailbox,
  authWorld,
  codeFor,
  insertClient,
  location,
  pkce,
  redeem,
} from "./auth-harness";
import type { AuthWorld } from "./auth-harness";
import { FAKE_APPLE_ORIGIN, createFakeApple } from "./_fake-apple";
import type { FakeApple } from "./_fake-apple";
import { createFakeGoogle } from "./_fake-google";
import type { FakeGoogle } from "./_fake-google";

const ADMIN = "admin@remy-id.test";
const PERSON = "somchai@remy-id.test";
const OTHER = "other@remy-id.test";
const GMAIL = "somchai@gmail.test";
const GOOGLE_SUB = "109876543210987654321";
const APPLE_SUB = "001234.0f9e8d7c6b5a.0042";
const RELAY = "k3x9@privaterelay.appleid.com";
const SERVICES_ID = "net.example.remy-id";
const GOOGLE_CLIENT = "remy-id-web.apps.googleusercontent.com";
const SPORT_EVENTS = "https://sport.example/events";
const META = { ip: null, country: null, userAgent: null };
const HOUR = 3_600_000;

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());

const realFetch = globalThis.fetch;

beforeEach(() => {
  mail.clear();
  resetAppleCachesForTests();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

interface World {
  w: AuthWorld;
  apple: FakeApple;
  google: FakeGoogle;
  /** SETs the apps' events URLs received. */
  events: Array<{ url: string; token: string }>;
  /** Apple answers 503 to revokes while true. */
  appleDown: { value: boolean };
}

async function world(): Promise<World> {
  const apple = await createFakeApple({
    servicesId: SERVICES_ID,
    returnUrls: [`${BASE}/api/auth/callback/apple`],
  });
  const google = await createFakeGoogle();
  const events: World["events"] = [];
  const appleDown = { value: false };
  const appleFetch = apple.asGlobalFetch();
  const googleFetch = google.asGlobalFetch();
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : "href" in input ? input.href : input.url;
    if (url.startsWith(FAKE_APPLE_ORIGIN)) {
      if (appleDown.value && url.endsWith("/auth/revoke")) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return appleFetch(input, init);
    }
    if (
      url.startsWith("https://oauth2.googleapis.com") ||
      url.startsWith("https://www.googleapis.com")
    ) {
      return googleFetch(input, init);
    }
    if (url.startsWith("https://sport.example/")) {
      events.push({ url, token: typeof init?.body === "string" ? init.body : "" });
      return new Response(null, { status: 202 });
    }
    throw new Error(`test: refusing to fetch ${url}`);
  };
  globalThis.fetch = Object.assign(fake, { preconnect: realFetch.preconnect });
  const s = apple.settings();
  const w = await authWorld(fx, ADMIN, {
    APPLE_CLIENT_ID: s.servicesId,
    APPLE_TEAM_ID: s.teamId,
    APPLE_KEY_ID: s.keyId,
    APPLE_PRIVATE_KEY: s.privateKeyPem,
    GOOGLE_CLIENT_ID: GOOGLE_CLIENT,
    GOOGLE_CLIENT_SECRET: "google-secret",
  });
  return { w, apple, google, events, appleDown };
}

function cookieHeader(browser: Browser): string {
  return [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** What /api/rpc builds for this browser's session (server/routes/api/rpc/[...path].ts). */
async function rpcContext(t: World, browser: Browser): Promise<RpcContext> {
  const headers = new Headers({ origin: BASE, cookie: cookieHeader(browser) });
  const session = await t.w.auth.api.getSession({ headers });
  if (!session) {
    throw new Error("not signed in");
  }
  return {
    credential: {
      kind: "session",
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name ?? null,
        emailVerified: session.user.emailVerified,
      },
      sessionId: session.session.id,
    },
    env: t.w.env,
    request: new Request(`${BASE}/api/rpc/account`, { method: "POST", headers }),
    auth: t.w.auth,
    // The browser keeps the cookies the procedure's response sets (the OAuth state).
    account: accountAuthPort(t.w.auth, headers, (cookie) => {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      browser.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }),
  };
}

/**
 * One /api/rpc request: `fn` in its own request scope, which ends only once the work the procedure
 * handed to waitUntil (the first delivery of notices to apps) is done, as the Worker does it.
 */
function asRequest<T>(t: World, fn: () => Promise<T>): Promise<T> {
  return t.w.run(fn);
}

async function signedIn(t: World, email: string): Promise<Browser> {
  const browser = new Browser(t.w, mail);
  expect((await browser.signIn(email)).status).toBe(200);
  return browser;
}

interface ProviderPerson {
  sub: string;
  email: string;
  isPrivateEmail?: boolean;
}

/** The provider's sign-in page answering the authorize URL, then the callback, as a browser. */
async function finishAtProvider(
  t: World,
  browser: Browser,
  provider: "google" | "apple",
  authorizeUrl: string,
  person: ProviderPerson,
): Promise<URL> {
  const authorize = new URL(authorizeUrl);
  const clientId = authorize.searchParams.get("client_id") ?? "";
  const redirectUri = authorize.searchParams.get("redirect_uri") ?? "";
  const state = authorize.searchParams.get("state") ?? "";
  if (provider === "google") {
    const code = t.google.issueCode({
      clientId,
      redirectUri,
      sub: person.sub,
      email: person.email,
    });
    const query = new URLSearchParams({ code, state });
    return location(await browser.send(`/callback/google?${query.toString()}`));
  }
  const code = t.apple.issueCode({
    clientId,
    redirectUri,
    sub: person.sub,
    email: person.email,
    isPrivateEmail: person.isPrivateEmail ?? false,
  });
  // Apple's form_post, relayed by Better Auth to its GET leg.
  const posted = await browser.send("/callback/apple", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, state }).toString(),
  });
  const back = location(posted);
  return location(await browser.send(`${back.pathname.replace(/^\/api\/auth/, "")}${back.search}`));
}

/** account.methods.connect, then the provider round trip; where the browser lands. */
async function connect(
  t: World,
  browser: Browser,
  provider: "google" | "apple",
  person: ProviderPerson,
): Promise<URL> {
  const { url } = await call(
    router.account.methods.connect,
    { provider },
    { context: await rpcContext(t, browser) },
  );
  return finishAtProvider(t, browser, provider, url, person);
}

/** "Continue with Apple" on /sign-in (a new Remy ID for a new Apple account). */
async function signInWithProvider(
  t: World,
  provider: "google" | "apple",
  person: ProviderPerson,
): Promise<{ browser: Browser; landed: URL }> {
  const browser = new Browser(t.w, mail);
  const start = await browser.postJson("/sign-in/social", {
    provider,
    callbackURL: "/account",
    disableRedirect: true,
  });
  expect(start.status).toBe(200);
  const body: unknown = await start.json();
  const url = typeof body === "object" && body !== null && "url" in body ? String(body.url) : "";
  const landed = await finishAtProvider(t, browser, provider, url, person);
  return { browser, landed };
}

async function methods(t: World, browser: Browser) {
  return call(router.account.methods.list, {}, { context: await rpcContext(t, browser) });
}

async function userIdOf(t: World, email: string): Promise<string> {
  const found = await row(t.w.db, "SELECT id FROM user WHERE email = ?", email);
  return typeof found?.id === "string" ? found.id : "";
}

async function links(t: World, userId: string): Promise<Array<string>> {
  return (
    await rows(
      t.w.db,
      "SELECT providerId FROM account WHERE userId = ? ORDER BY providerId",
      userId,
    )
  ).map((found) => String(found.providerId));
}

async function audits(t: World, action: string): Promise<Array<string>> {
  return (
    await rows(t.w.db, "SELECT detail FROM audit_log WHERE action = ? ORDER BY rowid", action)
  ).map((found) => String(found.detail));
}

/** Ages this browser's session, as if it signed in `hours` ago. */
async function ageSession(t: World, userId: string, hours: number): Promise<void> {
  await exec(
    t.w.db,
    "UPDATE session SET createdAt = ? WHERE userId = ?",
    Date.now() - hours * HOUR,
    userId,
  );
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected a refusal");
}

describe("connecting a sign-in method", () => {
  it("HTTP /link-social and /unlink-account are off; the procedure links Google with another email", async () => {
    const t = await world();
    const browser = await signedIn(t, PERSON);
    const userId = await userIdOf(t, PERSON);

    for (const path of ["/link-social", "/unlink-account"]) {
      const res = await browser.postJson(path, { provider: "google", providerId: "google" });
      expect(res.status, path).toBe(404);
    }

    const landed = await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    expect(`${landed.pathname}${landed.search}${landed.hash}`).toBe(
      "/account?connected=google#methods",
    );
    expect(await links(t, userId)).toEqual(["google"]);
    // The Remy ID keeps its own address.
    expect(await userIdOf(t, PERSON)).toBe(userId);
    expect(await audits(t, "account.method_connected")).toEqual([`Connected Google to ${PERSON}`]);
    expect(await audits(t, "auth.sign_in_failed")).toEqual([]);

    const list = await methods(t, browser);
    expect(list.email).toBe(PERSON);
    expect(list.emailCodes).toEqual({ usable: true });
    expect(list.connectable).toEqual(["apple"]);
    expect(list.methods).toMatchObject([
      {
        provider: "google",
        label: "Google",
        address: GMAIL,
        addressVerified: true,
        canDisconnect: true,
        canUseAddress: true,
      },
    ]);
  });

  it("Apple Hide My Email shows as such; connecting the same provider twice is refused", async () => {
    const t = await world();
    const browser = await signedIn(t, PERSON);
    const landed = await connect(t, browser, "apple", {
      sub: APPLE_SUB,
      email: RELAY,
      isPrivateEmail: true,
    });
    expect(landed.searchParams.get("connected")).toBe("apple");

    const list = await methods(t, browser);
    expect(list.methods).toMatchObject([
      { provider: "apple", label: "Apple · Hide My Email", relayAddress: RELAY },
    ]);
    expect(
      await refusal(
        call(
          router.account.methods.connect,
          { provider: "apple" },
          { context: await rpcContext(t, browser) },
        ),
      ),
    ).toBe("Apple is already connected to your Remy ID.");
  });

  it("an account that is already another Remy ID is refused as link_conflict, audited, not linked", async () => {
    const t = await world();
    // The person once signed in with Google, which made a separate Remy ID.
    const { landed: first } = await signInWithProvider(t, "google", {
      sub: GOOGLE_SUB,
      email: GMAIL,
    });
    expect(first.pathname).toBe("/account");
    const otherId = await userIdOf(t, GMAIL);
    expect(await links(t, otherId)).toEqual(["google"]);

    const browser = await signedIn(t, PERSON);
    const landed = await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    expect(landed.pathname).toBe("/account");
    expect(landed.hash).toBe("#methods");
    expect(landed.searchParams.get("link")).toBe("google");
    expect(landed.searchParams.get("error")).toBe("link_conflict");
    expect(landed.searchParams.get("error_description")).toBe("s…@gmail.test");

    expect(await links(t, await userIdOf(t, PERSON))).toEqual([]);
    expect(await links(t, otherId)).toEqual(["google"]);
    expect(await audits(t, "account.link_conflict")).toEqual([
      `${PERSON} tried to connect a Google account that is another Remy ID, ${GMAIL} (id ${otherId}): ask staff to merge`,
    ]);
    expect(await audits(t, "account.method_connected")).toEqual([]);
  });
});

describe("disconnecting a sign-in method", () => {
  it("needs a sign-in within 24 hours", async () => {
    const t = await world();
    const browser = await signedIn(t, PERSON);
    await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    const userId = await userIdOf(t, PERSON);
    const [google] = (await methods(t, browser)).methods;
    await ageSession(t, userId, 25);

    expect((await methods(t, browser)).signInFresh).toBe(false);
    expect(
      await refusal(
        call(
          router.account.methods.disconnect,
          { methodId: google.id },
          { context: await rpcContext(t, browser) },
        ),
      ),
    ).toBe(STALE_DISCONNECT_MESSAGE);
    expect(await links(t, userId)).toEqual(["google"]);
  });

  it("never the last way in: with email codes off, the only link stays", async () => {
    const t = await world();
    const browser = await signedIn(t, PERSON);
    await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    const userId = await userIdOf(t, PERSON);
    await setEmailOtpEnabled(false, ADMIN, META);

    const list = await methods(t, browser);
    expect(list.emailCodes).toEqual({ usable: false, reason: "off" });
    expect(list.methods[0]).toMatchObject({ canDisconnect: false, blockedReason: "last_way_in" });
    expect(
      await refusal(
        call(
          router.account.methods.disconnect,
          { methodId: list.methods[0].id },
          { context: await rpcContext(t, browser) },
        ),
      ),
    ).toBe(LAST_WAY_IN_MESSAGE);

    // With a second method connected, either may go.
    await connect(t, browser, "apple", { sub: APPLE_SUB, email: "somchai@icloud.test" });
    const both = await methods(t, browser);
    expect(both.methods.map((m) => m.canDisconnect)).toEqual([true, true]);
    const result = await call(
      router.account.methods.disconnect,
      { methodId: list.methods[0].id },
      { context: await rpcContext(t, browser) },
    );
    expect(result).toMatchObject({ ok: true, provider: "google", providers: [] });
    expect(await links(t, userId)).toEqual(["apple"]);
    expect(await audits(t, "account.method_disconnected")).toEqual([
      `Disconnected Google (${GMAIL}) from ${PERSON}`,
    ]);
  });

  it("a passkey is a way in: with email codes off, the only link may go while one is left", async () => {
    const t = await world();
    const browser = await signedIn(t, PERSON);
    await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    const userId = await userIdOf(t, PERSON);
    await setEmailOtpEnabled(false, ADMIN, META);
    await exec(
      t.w.db,
      `INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt)
       VALUES ('pk-1', 'Phone', 'key', ?, 'cred-1', 0, 'multiDevice', 1, ?)`,
      userId,
      Date.now(),
    );
    const [google] = (await methods(t, browser)).methods;
    expect(google).toMatchObject({ canDisconnect: true });
    await call(
      router.account.methods.disconnect,
      { methodId: google.id },
      { context: await rpcContext(t, browser) },
    );
    expect(await links(t, userId)).toEqual([]);
  });

  it("an Apple link is revoked at Apple; a failed revoke is queued for retries", async () => {
    const t = await world();
    const browser = await signedIn(t, PERSON);
    await connect(t, browser, "apple", { sub: APPLE_SUB, email: "somchai@icloud.test" });
    const userId = await userIdOf(t, PERSON);
    const refresh = String(
      (await row(t.w.db, "SELECT refreshToken FROM account WHERE userId = ?", userId))
        ?.refreshToken,
    );
    const [apple] = (await methods(t, browser)).methods;

    const result = await call(
      router.account.methods.disconnect,
      { methodId: apple.id },
      { context: await rpcContext(t, browser) },
    );
    expect(result.providers).toEqual([
      { provider: "apple", label: "Apple", ok: true, error: null },
    ]);
    expect(t.apple.tokens.get(refresh)?.revoked).toBe(true);
    expect(await links(t, userId)).toEqual([]);

    // Apple is down: the link still goes, the revoke is kept for the cron.
    await connect(t, browser, "apple", { sub: APPLE_SUB, email: "somchai@icloud.test" });
    const [again] = (await methods(t, browser)).methods;
    t.appleDown.value = true;
    const failed = await call(
      router.account.methods.disconnect,
      { methodId: again.id },
      { context: await rpcContext(t, browser) },
    );
    expect(failed.providers[0]).toMatchObject({ provider: "apple", ok: false });
    expect(await links(t, userId)).toEqual([]);
    const queued = await rows(
      t.w.db,
      "SELECT provider, clientId, userId, email FROM provider_revocation",
    );
    expect(queued).toEqual([{ provider: "apple", clientId: SERVICES_ID, userId, email: PERSON }]);
  });

  it("an Apple Hide My Email identity keeps Apple until another method is connected", async () => {
    const t = await world();
    const { browser } = await signInWithProvider(t, "apple", {
      sub: APPLE_SUB,
      email: RELAY,
      isPrivateEmail: true,
    });
    const userId = await userIdOf(t, RELAY);
    const first = await methods(t, browser);
    expect(first.emailIsRelay).toBe(true);
    expect(first.emailCodes).toEqual({ usable: true });
    expect(first.newIdentity).toBe(true);
    expect(first.methods[0]).toMatchObject({
      label: "Apple · Hide My Email",
      canDisconnect: false,
      blockedReason: "relay_needs_apple",
    });
    expect(
      await refusal(
        call(
          router.account.methods.disconnect,
          { methodId: first.methods[0].id },
          { context: await rpcContext(t, browser) },
        ),
      ),
    ).toBe(RELAY_NEEDS_APPLE_MESSAGE);

    await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    await call(
      router.account.methods.disconnect,
      { methodId: first.methods[0].id },
      { context: await rpcContext(t, browser) },
    );
    const after = await methods(t, browser);
    // Codes to the relay no longer count: Google is now the only way in.
    expect(after.emailCodes).toEqual({ usable: false, reason: "relay_unlinked" });
    expect(after.methods).toMatchObject([
      { provider: "google", canDisconnect: false, blockedReason: "last_way_in" },
    ]);
    expect(await links(t, userId)).toEqual(["google"]);
  });

  it("Apple's email-disabled stops codes to the relay counting; email-enabled restores them", async () => {
    const t = await world();
    const { browser } = await signInWithProvider(t, "apple", {
      sub: APPLE_SUB,
      email: RELAY,
      isPrivateEmail: true,
    });
    await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    const notify = async (type: "email-disabled" | "email-enabled") => {
      const sent = await t.apple.notification({
        type,
        sub: APPLE_SUB,
        aud: SERVICES_ID,
        email: RELAY,
        isPrivateEmail: true,
      });
      const res = await t.w.handle(
        new Request(`${BASE}/api/auth/apple/notifications`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: sent.body,
        }),
      );
      expect(res.status).toBe(200);
    };

    await notify("email-disabled");
    const off = await methods(t, browser);
    expect(off.emailCodes).toEqual({ usable: false, reason: "relay_forwarding_off" });
    // Two links: either may still go, but not both.
    expect(off.methods.map((m) => m.canDisconnect)).toEqual([true, true]);

    await notify("email-enabled");
    expect((await methods(t, browser)).emailCodes).toEqual({ usable: true });
  });
});

describe("account.email.use", () => {
  it("uses a linked method's verified address; the apps that know the person are told", async () => {
    const t = await world();
    const sport = await insertClient(t.w.db, "remy-sport", { name: "Remy Sport" });
    await setClientEventsUri("remy-sport", SPORT_EVENTS);
    const browser = await signedIn(t, PERSON);
    const userId = await userIdOf(t, PERSON);
    const p = pkce();
    expect((await redeem(t.w, sport, (await codeFor(browser, sport, p)) ?? "", p)).status).toBe(
      200,
    );
    await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    const [google] = (await methods(t, browser)).methods;

    const result = await asRequest(t, async () =>
      call(
        router.account.email.use,
        { methodId: google.id },
        { context: await rpcContext(t, browser) },
      ),
    );
    expect(result).toMatchObject({
      ok: true,
      email: GMAIL,
      previousEmail: PERSON,
      notified: [{ clientId: "remy-sport", name: "Remy Sport" }],
    });
    expect(await userIdOf(t, GMAIL)).toBe(userId);
    expect(t.events).toHaveLength(1);
    // jose's base64url, not Buffer: the tests program sees @cloudflare/workers-types (Buffer: any).
    const payload = JSON.parse(
      new TextDecoder().decode(base64url.decode(t.events[0].token.split(".")[1] ?? "")),
    );
    expect(Object.keys(payload.events)).toEqual([securityEventUri("identifier-changed")]);
    expect(payload.sub_id).toMatchObject({ sub: userId });
    expect(await audits(t, "account.email_changed")).toHaveLength(1);

    // The old address's codes no longer reach this Remy ID; the new one's do.
    const again = new Browser(t.w, mail);
    expect((await again.signIn(GMAIL)).status).toBe(200);
    expect(await userIdOf(t, PERSON)).toBe("");
  });

  it("refuses an address another Remy ID has (ask staff to merge) and a staff address", async () => {
    const t = await world();
    await signedIn(t, OTHER);
    const browser = await signedIn(t, PERSON);
    await connect(t, browser, "google", { sub: GOOGLE_SUB, email: OTHER });
    const [google] = (await methods(t, browser)).methods;
    expect(google).toMatchObject({ canUseAddress: false, addressBlockedReason: "taken" });
    expect(
      await refusal(
        asRequest(t, async () =>
          call(
            router.account.email.use,
            { methodId: google.id },
            { context: await rpcContext(t, browser) },
          ),
        ),
      ),
    ).toBe(
      "That address belongs to your other Remy ID. Ask the Remy team to merge the two into one.",
    );
    expect(await audits(t, "account.link_conflict")).toHaveLength(1);

    const admin = await signedIn(t, ADMIN);
    await connect(t, admin, "apple", { sub: APPLE_SUB, email: "admin@icloud.test" });
    const [apple] = (await methods(t, admin)).methods;
    expect(apple).toMatchObject({ canUseAddress: false, addressBlockedReason: "staff" });
  });
});

describe("sign-in audit for provider callbacks", () => {
  it("one auth.sign_in per provider sign-in (Apple's form POST relay is not a failure)", async () => {
    const t = await world();
    await signInWithProvider(t, "apple", { sub: APPLE_SUB, email: RELAY, isPrivateEmail: true });
    await signInWithProvider(t, "google", { sub: GOOGLE_SUB, email: GMAIL });
    expect(
      await rows(
        t.w.db,
        "SELECT action, target, detail FROM audit_log WHERE action LIKE 'auth.sign_in%' ORDER BY rowid",
      ),
    ).toEqual([
      { action: "auth.sign_in", target: "apple", detail: "Signed in with apple" },
      { action: "auth.sign_in", target: "google", detail: "Signed in with google" },
    ]);
  });
});

/** The signed CLI, with the request's Better Auth to sign the notices. */
function staff(t: World): RpcContext {
  return {
    ...asSignedCli(t.w.env, new Request(`${BASE}/api/rpc/users/merge`, { method: "POST" })),
    auth: t.w.auth,
  };
}

/** Two Remy IDs of one person: email codes (kept) and an Apple Hide My Email sign-in (merged). */
async function twoIdentities(t: World) {
  const sport = await insertClient(t.w.db, "remy-sport", { name: "Remy Sport" });
  const docs = await insertClient(t.w.db, "remy-docs", { name: "Remy Docs" });
  await setClientEventsUri("remy-sport", SPORT_EVENTS);
  const kept = await signedIn(t, PERSON);
  const p = pkce();
  expect((await redeem(t.w, sport, (await codeFor(kept, sport, p)) ?? "", p)).status).toBe(200);
  const { browser: merged } = await signInWithProvider(t, "apple", {
    sub: APPLE_SUB,
    email: RELAY,
    isPrivateEmail: true,
  });
  for (const client of [sport, docs]) {
    const q = pkce();
    expect((await redeem(t.w, client, (await codeFor(merged, client, q)) ?? "", q)).status).toBe(
      200,
    );
  }
  const keepId = await userIdOf(t, PERSON);
  const mergeId = await userIdOf(t, RELAY);
  await exec(
    t.w.db,
    "INSERT INTO apple_grant (userId, appleClientId, refreshToken, updatedAt) VALUES (?, ?, ?, ?)",
    mergeId,
    "net.example.placeholder",
    "r-app-token",
    Date.now(),
  );
  await exec(
    t.w.db,
    "INSERT INTO apple_relay_off (appleSub, userId, email, since) VALUES (?, ?, ?, ?)",
    APPLE_SUB,
    mergeId,
    RELAY,
    Date.now(),
  );
  t.events.length = 0;
  return { kept, merged, keepId, mergeId };
}

describe("users.merge", () => {
  it("moves the sign-in methods, deletes the merged Remy ID and tells its apps which one it is now", async () => {
    const t = await world();
    const { kept, merged, keepId, mergeId } = await twoIdentities(t);

    const result = await asRequest(t, () =>
      call(router.users.merge, { keepUserId: keepId, mergeUserId: mergeId }, { context: staff(t) }),
    );
    expect(result).toMatchObject({
      ok: true,
      kept: { userId: keepId, email: PERSON },
      merged: { userId: mergeId, email: RELAY },
      links: 1,
      notified: [{ clientId: "remy-sport", name: "Remy Sport" }],
      noEventsUri: [{ clientId: "remy-docs", name: "Remy Docs" }],
    });
    expect(result.sessions).toBeGreaterThan(0);

    expect(await userIdOf(t, RELAY)).toBe("");
    expect(await links(t, keepId)).toEqual(["apple"]);
    expect(await rows(t.w.db, "SELECT userId FROM apple_grant")).toEqual([{ userId: keepId }]);
    expect(await rows(t.w.db, "SELECT userId FROM apple_relay_off")).toEqual([{ userId: keepId }]);
    expect(
      (
        await rows(
          t.w.db,
          "SELECT clientId FROM user_client_link WHERE userId = ? ORDER BY clientId",
          keepId,
        )
      ).map((found) => found.clientId),
    ).toEqual(["remy-docs", "remy-sport"]);
    // The merged identity's browser is signed out; the kept one now signs in with Apple too.
    expect(
      await t.w.auth.api.getSession({ headers: new Headers({ cookie: cookieHeader(merged) }) }),
    ).toBeNull();
    expect((await methods(t, kept)).methods).toMatchObject([
      { provider: "apple", label: "Apple · Hide My Email" },
    ]);

    expect(t.events).toHaveLength(1);
    // jose's base64url, not Buffer: the tests program sees @cloudflare/workers-types (Buffer: any).
    const payload = JSON.parse(
      new TextDecoder().decode(base64url.decode(t.events[0].token.split(".")[1] ?? "")),
    );
    expect(payload.events).toEqual({
      "https://remy-id.ubuntusoftware.net/secevent/identity-merged": {
        subject: { format: "iss_sub", iss: ISSUER, sub: mergeId },
        into: { format: "iss_sub", iss: ISSUER, sub: keepId },
      },
    });
    const [detail] = await audits(t, "user.merged");
    expect(detail).toContain(
      `Merged ${RELAY} (id ${mergeId}) into ${PERSON} (id ${keepId}): moved 1 sign-in link, removed 1 session and 0 consents; told 1 app (Remy Sport)`,
    );
  });

  it("refuses the same Remy ID twice, merging staff away, and a disabled one until confirmed", async () => {
    const t = await world();
    const { keepId, mergeId } = await twoIdentities(t);
    await signedIn(t, ADMIN);
    const adminId = await userIdOf(t, ADMIN);
    const merge = (input: { keepUserId: string; mergeUserId: string; includeDisabled?: boolean }) =>
      asRequest(t, () => call(router.users.merge, input, { context: staff(t) }));

    expect(await refusal(merge({ keepUserId: keepId, mergeUserId: keepId }))).toBe(
      "Choose two different accounts: one to keep and one to merge into it.",
    );
    expect(await refusal(merge({ keepUserId: keepId, mergeUserId: adminId }))).toContain(
      "is in ADMIN_EMAILS, and merging would delete it",
    );
    await disableUser(
      {
        env: t.w.env,
        meta: META,
        signer: () => setSignerFromAuth(t.w.auth),
        defer: () => undefined,
      },
      { userId: mergeId, actorEmail: ADMIN },
    );
    expect(await refusal(merge({ keepUserId: keepId, mergeUserId: mergeId }))).toBe(
      `${RELAY} is disabled. Confirm that you want to merge a disabled account (--include-disabled), or enable it first.`,
    );
    const result = await merge({ keepUserId: keepId, mergeUserId: mergeId, includeDisabled: true });
    expect(result.ok).toBe(true);
    expect(await userIdOf(t, RELAY)).toBe("");
  });
});

// ---------------------------------------------------------------------------------------------
// Security emails to the person (server/lib/account-notices.ts): what changed, when, what to do if it
// wasn't them; in their language; never a link or a code. Sent after the response, so each change
// is one request scope (asRequest, or the harness's own for Better Auth's callbacks).
// ---------------------------------------------------------------------------------------------

/**
 * The notices captured since the last clear (sign-in codes left out), as { to, subject }, by
 * address: notices to several people are sent side by side.
 */
function notices(): Array<{ to: string; subject: string }> {
  return mail.sent
    .filter((sent) => !/\d{6}/.test(sent.text))
    .map(({ to, subject }) => ({ to, subject }))
    .sort((a, b) => a.to.localeCompare(b.to));
}

function noticeTo(to: string): { subject: string; text: string } {
  const found = mail.sent.find((sent) => sent.to === to && !/\d{6}/.test(sent.text));
  if (!found) {
    throw new Error(`no notice to ${to}: ${JSON.stringify(mail.sent.map((s) => s.subject))}`);
  }
  return found;
}

/** Never a link or a code, and always the help and the "we never ask" lines. */
function expectSafeNotice(text: string): void {
  expect(text).not.toMatch(/https?:\/\/|www\./);
  expect(text).not.toMatch(/\d{6}/);
  expect(text).toContain("If you need help, contact an administrator of Remy ID.");
  expect(text).toContain("Remy ID never asks for your sign-in code");
}

describe("security emails to the person", () => {
  it("connecting and disconnecting Google from /account each email the person", async () => {
    const t = await world();
    const browser = await signedIn(t, PERSON);
    const userId = await userIdOf(t, PERSON);
    mail.clear();

    await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    expect(notices()).toEqual([
      { to: PERSON, subject: "Google was connected to your Remy ID account" },
    ]);
    const connected = noticeTo(PERSON).text;
    expect(connected).toContain(`Google was connected to your Remy ID account (${PERSON}) on `);
    expect(connected).toContain(" UTC");
    expect(connected).toContain("If you didn't make this change, sign in to Remy ID");
    expectSafeNotice(connected);

    mail.clear();
    const [google] = (await methods(t, browser)).methods;
    await asRequest(t, async () =>
      call(
        router.account.methods.disconnect,
        { methodId: google.id },
        { context: await rpcContext(t, browser) },
      ),
    );
    expect(await links(t, userId)).toEqual([]);
    expect(notices()).toEqual([
      { to: PERSON, subject: "Google was disconnected from your Remy ID account" },
    ]);
    expectSafeNotice(noticeTo(PERSON).text);
  });

  it("a first sign-in with Google is no news; Google linked at sign-in to an existing account is", async () => {
    const t = await world();
    mail.clear();
    await signInWithProvider(t, "google", { sub: GOOGLE_SUB, email: GMAIL });
    expect(notices()).toEqual([]);

    // An email-code account, then Google with the same verified address: Better Auth links it.
    await signedIn(t, PERSON);
    mail.clear();
    await signInWithProvider(t, "google", { sub: "200000000000000000002", email: PERSON });
    expect(await links(t, await userIdOf(t, PERSON))).toEqual(["google"]);
    expect(notices()).toEqual([
      { to: PERSON, subject: "Google was connected to your Remy ID account" },
    ]);
  });

  it("a new address emails both the old and the new one, in the person's language", async () => {
    const t = await world();
    const browser = await signedIn(t, PERSON);
    await connect(t, browser, "google", { sub: GOOGLE_SUB, email: GMAIL });
    await call(
      router.account.setLocale,
      { locale: "th" },
      { context: await rpcContext(t, browser) },
    );
    const [google] = (await methods(t, browser)).methods;
    mail.clear();

    await asRequest(t, async () =>
      call(
        router.account.email.use,
        { methodId: google.id },
        { context: await rpcContext(t, browser) },
      ),
    );
    expect(notices().map((notice) => notice.to)).toEqual([GMAIL, PERSON].sort());
    for (const to of [PERSON, GMAIL]) {
      const { subject, text } = noticeTo(to);
      expect(subject).not.toMatch(/[A-Za-z]{5}/);
      expect(text).toContain(PERSON);
      expect(text).toContain(GMAIL);
      expect(text).not.toMatch(/https?:\/\//);
    }
  });

  it("deleting your own account emails the address it had", async () => {
    const t = await world();
    const browser = await signedIn(t, PERSON);
    mail.clear();
    await asRequest(t, async () =>
      call(router.account.delete, { confirm: PERSON }, { context: await rpcContext(t, browser) }),
    );
    expect(notices()).toEqual([{ to: PERSON, subject: "Your Remy ID account was deleted" }]);
    const { text } = noticeTo(PERSON);
    expect(text).toContain(`Your Remy ID account (${PERSON}) was deleted on `);
    expect(text).toContain("If you didn't delete your account, contact an administrator");
    expectSafeNotice(text);
  });

  it("staff deleting or merging an account email the people it was about", async () => {
    const t = await world();
    const { keepId, mergeId } = await twoIdentities(t);
    mail.clear();
    await asRequest(t, () =>
      call(router.users.merge, { keepUserId: keepId, mergeUserId: mergeId }, { context: staff(t) }),
    );
    expect(notices()).toEqual(
      [
        { to: RELAY, subject: "Your Remy ID account was merged into another account" },
        { to: PERSON, subject: "Apple was connected to your Remy ID account" },
      ].sort((a, b) => a.to.localeCompare(b.to)),
    );
    expect(noticeTo(RELAY).text).toContain(
      `An administrator merged your Remy ID account (${RELAY}) into the account for ${PERSON} on `,
    );

    await signedIn(t, OTHER);
    const otherId = await userIdOf(t, OTHER);
    await asRequest(t, () =>
      call(router.users.disable, { userId: otherId }, { context: staff(t) }),
    );
    mail.clear();
    await asRequest(t, () => call(router.users.delete, { userId: otherId }, { context: staff(t) }));
    expect(notices()).toEqual([{ to: OTHER, subject: "Your Remy ID account was deleted" }]);
    expect(noticeTo(OTHER).text).toContain(
      `An administrator deleted your Remy ID account (${OTHER}) on `,
    );
  });
});
