// Better Auth's own Apple provider with what src/lib/apple.ts gives it, against the fake Apple:
// the provider config as an async function (so the Worker mints the client secret at request time
// instead of storing a 6-month JWT), the audience list (Services ID + bundle IDs), and what the web
// callback stores (the refresh token Remy ID revokes on delete). Plain betterAuth + the memory
// adapter, so this pins Better Auth's behaviour independently of src/auth.ts.
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  APPLE_AUTHORIZE_URL,
  appleAudiences,
  appleClientSecret,
  resetAppleCachesForTests,
} from "../src/lib/apple";
import type { AppleSettings } from "../src/lib/apple";
import { createFakeApple } from "./_fake-apple";
import type { FakeApple } from "./_fake-apple";
import { textOfBase64Url } from "./_bytes";

const BASE = "http://localhost:5198";
const CALLBACK = `${BASE}/api/auth/callback/apple`;
const SERVICES_ID = "net.example.remy-id";
const BUNDLE_ID = "net.example.placeholder";
const APPLE_SUB = "001234.0f9e8d7c6b5a.0042";
const RELAY = "k3x9@privaterelay.appleid.com";

const UrlBody = z.object({ url: z.string() });
const Segment = z.record(z.string(), z.json());
const realFetch = globalThis.fetch;

function claimsOf(jwt: string) {
  return Segment.parse(JSON.parse(textOfBase64Url(jwt.split(".")[1] ?? "")));
}

beforeEach(() => {
  resetAppleCachesForTests();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A row in Better Auth's memory adapter. */
type MemoryRow = Record<string, string | number | boolean | Date | null>;
type MemoryDb = Record<"user" | "session" | "account" | "verification", Array<MemoryRow>>;

function authFor(settings: AppleSettings, db: MemoryDb, minted: Array<number>) {
  return betterAuth({
    baseURL: BASE,
    secret: "apple-better-auth-test-secret-0123456789abcdef",
    database: memoryAdapter(db),
    trustedOrigins: ["https://appleid.apple.com"],
    logger: { disabled: true },
    rateLimit: { enabled: false },
    socialProviders: {
      // What src/auth.ts does: Better Auth resolves this when it builds its context.
      apple: async () => {
        try {
          const clientSecret = await appleClientSecret(settings, settings.servicesId, Date.now());
          minted.push(Date.now());
          return {
            clientId: settings.servicesId,
            clientSecret,
            audience: appleAudiences(settings.servicesId, [BUNDLE_ID]),
            disableIdTokenSignIn: true,
          };
        } catch {
          return { clientId: "", clientSecret: "", enabled: false };
        }
      },
    },
  });
}

interface World {
  fake: FakeApple;
  db: MemoryDb;
  auth: ReturnType<typeof authFor>;
  minted: Array<number>;
}

async function world(options: { mintFails?: boolean } = {}): Promise<World> {
  const fake = await createFakeApple({ servicesId: SERVICES_ID, returnUrls: [CALLBACK] });
  fake.registerClient({ clientId: BUNDLE_ID, kind: "app" });
  globalThis.fetch = Object.assign(fake.asGlobalFetch(), { preconnect: realFetch.preconnect });
  const settings: AppleSettings = options.mintFails
    ? { ...fake.settings(), privateKeyPem: "bm90IGEga2V5" }
    : fake.settings();
  const db: MemoryDb = { user: [], session: [], account: [], verification: [] };
  const minted: Array<number> = [];
  const auth = authFor(settings, db, minted);
  return { fake, db, auth, minted };
}

async function send(w: World, path: string, init: RequestInit = {}, cookie = "") {
  const headers = new Headers(init.headers);
  if (cookie) {
    headers.set("cookie", cookie);
  }
  return w.auth.handler(
    new Request(`${BASE}/api/auth${path}`, { ...init, headers, redirect: "manual" }),
  );
}

function cookiesOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

describe("Better Auth's Apple provider, fed by src/lib/apple.ts", () => {
  it("web sign-in: Services ID, a freshly minted ES256 secret, and the refresh token is stored", async () => {
    const w = await world();
    const start = await send(w, "/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ provider: "apple", callbackURL: "/account", disableRedirect: true }),
    });
    expect(start.status).toBe(200);
    const authorize = new URL(UrlBody.parse(await start.json()).url);
    expect(`${authorize.origin}${authorize.pathname}`).toBe(APPLE_AUTHORIZE_URL);
    expect(authorize.searchParams.get("client_id")).toBe(SERVICES_ID);
    expect(authorize.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(authorize.searchParams.get("response_mode")).toBe("form_post");

    // Apple posts the code back (cross-site, no cookies on the POST); Better Auth turns the POST
    // into a GET on the same URL so its state cookie comes along.
    const code = w.fake.issueCode({
      clientId: SERVICES_ID,
      redirectUri: CALLBACK,
      sub: APPLE_SUB,
      email: RELAY,
      isPrivateEmail: true,
    });
    const posted = await send(w, "/callback/apple", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://appleid.apple.com",
      },
      body: new URLSearchParams({
        code,
        state: authorize.searchParams.get("state") ?? "",
      }).toString(),
    });
    expect(posted.status).toBe(302);
    const back = new URL(posted.headers.get("location") ?? "");
    const done = await send(
      w,
      `${back.pathname.replace(/^\/api\/auth/, "")}${back.search}`,
      {},
      cookiesOf(start),
    );
    expect(done.status).toBe(302);
    expect(new URL(done.headers.get("location") ?? "", BASE).pathname).toBe("/account");

    const token = w.fake.calls.find((c) => c.path === "/auth/token");
    expect(token?.form.client_id).toBe(SERVICES_ID);
    expect(claimsOf(token?.form.client_secret ?? "")).toMatchObject({
      iss: w.fake.teamId,
      sub: SERVICES_ID,
      aud: "https://appleid.apple.com",
    });

    const account = w.db.account.find((a) => a.providerId === "apple");
    expect(account?.accountId).toBe(APPLE_SUB);
    expect(w.fake.tokens.get(String(account?.refreshToken))?.kind).toBe("refresh_token");
    expect(typeof account?.idToken).toBe("string");
    expect(w.db.user.find((u) => u.id === account?.userId)?.email).toBe(RELAY);
    expect(w.minted.length).toBeGreaterThan(0);
  });

  it("a phone's id_token is refused (disableIdTokenSignIn), even for a listed bundle ID", async () => {
    const w = await world();
    const idToken = await w.fake.idToken({ aud: BUNDLE_ID, sub: APPLE_SUB, email: RELAY });
    const res = await send(w, "/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ provider: "apple", idToken: { token: idToken } }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(w.db.user).toEqual([]);
  });

  it("a key that can't sign switches Apple off instead of breaking every request", async () => {
    const w = await world({ mintFails: true });
    const res = await send(w, "/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ provider: "apple", callbackURL: "/account", disableRedirect: true }),
    });
    expect(res.status).toBe(404);
    const ok = await send(w, "/ok");
    expect(ok.status).toBe(200);
  });
});
