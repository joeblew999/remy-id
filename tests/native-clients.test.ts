// Native apps (Tauri, iOS, Android) sign in to Remy ID the RFC 8252 way: a public client registered
// through clients.register (src/lib/clients.ts), PKCE S256, the system browser, and a redirect back
// to a private-use reverse-DNS scheme or to 127.0.0.1 on any port. These tests run remy-id's REAL
// Better Auth config (src/auth.ts) over the production D1 schema on node:sqlite and drive it like
// the app and the browser would. The same flow, live against a server: `bun run prove:native`
// (cli/prove-native.ts). Guide: plans/native-apps.md.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { AsyncRemoteCallback } from "drizzle-orm/sqlite-proxy";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { adapterSchema } from "../.void/better-auth-schema";
import { RegisterClientInputSchema } from "../src/contract/admin";
import { isAdminError, validateRedirectUri } from "../src/lib/admin";
import type { D1DatabaseLike } from "../src/lib/admin";
import { listLauncherApps } from "../src/lib/apps";
import { listClients, registerClient } from "../src/lib/clients";

// src/auth.ts sends the sign-in code with void/email and audits through void's waitUntil, which
// both need the Worker's request scope: stand-ins that keep the email and run the promise.
const mail = vi.hoisted(() => ({ sent: new Array<{ to: string; text: string }>() }));
vi.mock("void", () => ({ waitUntil: (promise: Promise<unknown>) => promise }));
vi.mock("void/email", () => ({
  sendEmail: async (message: { to: string; text: string }) => {
    mail.sent.push(message);
    return { ok: true };
  },
}));

const BASE = "http://localhost:5198";
const ISSUER = `${BASE}/api/auth`;
const SECRET = "native-clients-test-secret-0123456789abcdefghijklmn";
const USER = "someone@remy-id.test";
const ADMIN = "admin@remy-id.test";
const META = { ip: null, country: null, userAgent: null };
const SCOPE = "openid profile email offline_access";
const CLIENT_ID = "remy-sport-native";
const SCHEME_REDIRECT = "net.ubuntusoftware.remysport:/oauth/callback";
const LOOPBACK_REDIRECT = "http://127.0.0.1/callback";
const MIGRATIONS = new URL("../src/db/migrations/", import.meta.url);

type SqlValue = null | number | bigint | string;

function toSqlValues(values: ReadonlyArray<unknown>): Array<SqlValue> {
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

function freshSqlite(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    for (const statement of readFileSync(new URL(name, MIGRATIONS), "utf8").split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) {
        sqlite.exec(statement);
      }
    }
  }
  return sqlite;
}

/** The D1 API subset remy-id's own code uses (src/lib/*), over node:sqlite. */
function d1(sqlite: DatabaseSync): D1DatabaseLike {
  const bound = (query: string, raw: ReadonlyArray<unknown>) => {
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
      async run(): Promise<object> {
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

function drizzleOver(sqlite: DatabaseSync) {
  const callback: AsyncRemoteCallback = async (sql, params, method) => {
    const statement = sqlite.prepare(sql);
    const values = toSqlValues(params);
    if (method === "run") {
      statement.run(...values);
      return { rows: [] };
    }
    statement.setReturnArrays(true);
    if (method === "get") {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setReturnArrays(true): one row as an array
      return { rows: (statement.get(...values) ?? []) as Array<unknown> };
    }
    return { rows: statement.all(...values) };
  };
  return drizzleAdapter(drizzle(callback), { provider: "sqlite", schema: adapterSchema });
}

type TestEnv = { BETTER_AUTH_SECRET: string; ADMIN_EMAILS: string; DB: D1DatabaseLike };

/** src/auth.ts's default export: the config function Void calls per request. */
type AuthConfigFactory = (ctx: {
  defaults: BetterAuthOptions;
  env: TestEnv;
  dialect: "sqlite";
  request: Request;
}) => BetterAuthOptions;

function isAuthConfigFactory(value: unknown): value is AuthConfigFactory {
  return typeof value === "function";
}

/** Non-literal specifier: keeps src/auth.ts's types (and workers-types) out of the tests program. */
const AUTH_CONFIG_MODULE = "../src/auth.ts";

async function loadAuthConfig(): Promise<AuthConfigFactory> {
  const mod: unknown = await import(/* @vite-ignore */ AUTH_CONFIG_MODULE);
  const factory: unknown =
    typeof mod === "object" && mod !== null && "default" in mod ? mod.default : null;
  if (!isAuthConfigFactory(factory)) {
    throw new Error("src/auth.ts has no default config function");
  }
  return factory;
}

/**
 * One remy-id with one native app, registered the supported way (clients.register's logic). It
 * skips consent (an admin's explicit choice) so the flows below test PKCE and tokens; the default
 * for a new native client is the consent screen ("consent for native clients" below).
 */
async function world() {
  const sqlite = freshSqlite();
  const db = d1(sqlite);
  const env: TestEnv = { BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: ADMIN, DB: db };
  const options = (await loadAuthConfig())({
    defaults: { secret: SECRET, baseURL: BASE, database: drizzleOver(sqlite) },
    env,
    dialect: "sqlite",
    request: new Request(BASE),
  });
  const auth = betterAuth({
    ...options,
    rateLimit: { enabled: false },
    logger: { disabled: true },
  });
  const registered = await registerClient(
    db,
    RegisterClientInputSchema.parse({
      clientId: CLIENT_ID,
      name: "Remy Sport",
      applicationType: "native",
      redirectUris: [SCHEME_REDIRECT, LOOPBACK_REDIRECT],
      skipConsent: true,
    }),
    ADMIN,
    META,
  );
  return { sqlite, db, auth, registered };
}

type World = Awaited<ReturnType<typeof world>>;

/** The system browser: keeps the cookies remy-id sets, follows nothing by itself. */
class Browser {
  readonly cookies = new Map<string, string>();

  constructor(readonly w: World) {}

  async send(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", BASE);
    if (this.cookies.size > 0) {
      headers.set(
        "cookie",
        [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    }
    const res = await this.w.auth.handler(
      new Request(`${BASE}/api/auth${path}`, { ...init, headers, redirect: "manual" }),
    );
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return res;
  }

  postJson(path: string, body: object): Promise<Response> {
    return this.send(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** Email-code sign-in as /sign-in does it, with the signed OAuth query. Returns where it goes. */
  async signIn(email: string, oauthQuery: string): Promise<string> {
    mail.sent.length = 0;
    expect(
      (await this.postJson("/email-otp/send-verification-otp", { email, type: "sign-in" })).status,
    ).toBe(200);
    const otp = /\d{6}/.exec(mail.sent.find((m) => m.to === email)?.text ?? "")?.[0] ?? "";
    const res = await this.postJson("/sign-in/email-otp", { email, otp, oauth_query: oauthQuery });
    expect(res.status).toBe(200);
    return z.object({ url: z.string() }).parse(await res.json()).url;
  }
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizePath(params: Record<string, string>): string {
  return `/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: SCHEME_REDIRECT,
    scope: SCOPE,
    state: "state-123",
    ...params,
  }).toString()}`;
}

/** Location split as an app sees it: the redirect URI it registered, and the query. */
function callback(location: string): { base: string; params: URLSearchParams } {
  const at = location.indexOf("?");
  return {
    base: at >= 0 ? location.slice(0, at) : location,
    params: new URLSearchParams(at >= 0 ? location.slice(at + 1) : ""),
  };
}

function token(w: World, form: Record<string, string>): Promise<Response> {
  return w.auth.handler(
    new Request(`${ISSUER}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    }),
  );
}

const TokensSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  id_token: z.string(),
  scope: z.string(),
});

/** A signed-in browser and a code for `redirectUri` (the client skips consent: first-party). */
async function signedInWithCode(w: World, redirectUri = SCHEME_REDIRECT) {
  const browser = new Browser(w);
  const p = pkce();
  const toSignIn = await browser.send(
    authorizePath({
      redirect_uri: redirectUri,
      code_challenge: p.challenge,
      code_challenge_method: "S256",
    }),
  );
  expect(toSignIn.status).toBe(302);
  const signInUrl = new URL(toSignIn.headers.get("location") ?? "", BASE);
  expect(signInUrl.pathname).toBe("/sign-in");
  const location = await browser.signIn(USER, signInUrl.search.slice(1));
  return { browser, p, location, ...callback(location) };
}

/** Another code from an already signed-in browser. */
async function codeFrom(browser: Browser, redirectUri = SCHEME_REDIRECT) {
  const p = pkce();
  const res = await browser.send(
    authorizePath({
      redirect_uri: redirectUri,
      code_challenge: p.challenge,
      code_challenge_method: "S256",
    }),
  );
  return { p, location: res.headers.get("location") ?? "", status: res.status };
}

describe("registering a native client (clients.register)", () => {
  it("makes a public PKCE client: no secret, auth method none, PKCE required", async () => {
    const w = await world();
    expect(w.registered).toMatchObject({ outcome: "created", clientSecret: null });
    expect(
      w.sqlite
        .prepare(
          "SELECT clientSecret, tokenEndpointAuthMethod, requirePKCE, applicationType FROM oauthClient WHERE clientId = ?",
        )
        .get(CLIENT_ID),
    ).toEqual({
      clientSecret: null,
      tokenEndpointAuthMethod: "none",
      requirePKCE: 1,
      applicationType: "native",
    });
  });

  it("derives no logout URI or launch URL from a loopback redirect, and no launcher tile", async () => {
    const w = await world();
    const { clients } = await listClients(w.db);
    expect(clients.find((c) => c.clientId === CLIENT_ID)).toMatchObject({
      applicationType: "native",
      postLogoutRedirectUris: [],
      launchUrl: null,
    });
    expect(await listLauncherApps(w.db, { isStaff: true })).toEqual([]);
  });

  it("refuses a client secret", async () => {
    const w = await world();
    const error: unknown = await registerClient(
      w.db,
      RegisterClientInputSchema.parse({
        clientId: CLIENT_ID,
        name: "Remy Sport",
        redirectUris: [SCHEME_REDIRECT],
        rotate: true,
      }),
      ADMIN,
      META,
    ).catch((error_: unknown) => error_);
    expect(isAdminError(error) && error.adminStatus).toBe(400);
  });
});

describe("native redirect URIs (RFC 8252)", () => {
  it.each([
    ["net.ubuntusoftware.remysport:/oauth/callback", true],
    ["http://127.0.0.1/callback", true],
    ["http://127.0.0.1:8765/callback", true],
    ["http://[::1]/callback", true],
    ["https://remy.ubuntusoftware.net/app/callback", true],
    ["https://127.0.0.1/callback", false],
    ["https://localhost:8443/callback", false],
    ["remysport:/oauth/callback", false],
    ["net.ubuntusoftware.remysport://oauth/callback", false],
    ["net.ubuntusoftware.remysport:oauth/callback", false],
    ["Net.Ubuntusoftware.Remysport:/oauth/callback", false],
    ["net.ubuntusoftware.remysport:/oauth/*", false],
    ["net.ubuntusoftware.remysport:/oauth/callback#x", false],
  ])("%s → %s", (uri, ok) => {
    expect(validateRedirectUri(uri, "native").ok).toBe(ok);
  });

  it("keeps custom schemes off web clients", () => {
    expect(validateRedirectUri(SCHEME_REDIRECT, "web").ok).toBe(false);
  });
});

describe("signing in a native app (real src/auth.ts config)", () => {
  it("advertises public clients and S256 only in discovery", async () => {
    const w = await world();
    const res = await w.auth.handler(new Request(`${ISSUER}/.well-known/openid-configuration`));
    expect(await res.json()).toMatchObject({
      token_endpoint_auth_methods_supported: expect.arrayContaining(["none"]),
      revocation_endpoint_auth_methods_supported: expect.arrayContaining(["none"]),
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("sends the code to the app's scheme, and swaps it for tokens with the verifier and no secret", async () => {
    const w = await world();
    const { p, base, params } = await signedInWithCode(w);
    expect(base).toBe(SCHEME_REDIRECT);
    expect(params.get("state")).toBe("state-123");
    expect(params.get("iss")).toBe(ISSUER);

    const res = await token(w, {
      grant_type: "authorization_code",
      code: params.get("code") ?? "",
      redirect_uri: SCHEME_REDIRECT,
      client_id: CLIENT_ID,
      code_verifier: p.verifier,
    });
    expect(res.status).toBe(200);
    const tokens = TokensSchema.parse(await res.json());
    expect(tokens.scope).toBe(SCOPE);

    const userinfo = await w.auth.handler(
      new Request(`${ISSUER}/oauth2/userinfo`, {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      }),
    );
    expect(await userinfo.json()).toMatchObject({ email: USER });
  });

  it("rotates the refresh token, and a replayed one revokes the family", async () => {
    const w = await world();
    const { p, params } = await signedInWithCode(w);
    const first = TokensSchema.parse(
      await (
        await token(w, {
          grant_type: "authorization_code",
          code: params.get("code") ?? "",
          redirect_uri: SCHEME_REDIRECT,
          client_id: CLIENT_ID,
          code_verifier: p.verifier,
        })
      ).json(),
    );
    const refresh = (refreshToken: string) =>
      token(w, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: CLIENT_ID });

    const renewed = await refresh(first.refresh_token);
    expect(renewed.status).toBe(200);
    const second = TokensSchema.parse(await renewed.json());
    expect(second.refresh_token).not.toBe(first.refresh_token);

    expect((await refresh(first.refresh_token)).status).toBe(400);
    expect((await refresh(second.refresh_token)).status).toBe(400);
  });

  it("signs out by revoking the refresh token with only the client id", async () => {
    const w = await world();
    const { p, params } = await signedInWithCode(w);
    const tokens = TokensSchema.parse(
      await (
        await token(w, {
          grant_type: "authorization_code",
          code: params.get("code") ?? "",
          redirect_uri: SCHEME_REDIRECT,
          client_id: CLIENT_ID,
          code_verifier: p.verifier,
        })
      ).json(),
    );
    const revoked = await w.auth.handler(
      new Request(`${ISSUER}/oauth2/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: tokens.refresh_token,
          token_type_hint: "refresh_token",
          client_id: CLIENT_ID,
        }),
      }),
    );
    expect(revoked.status).toBe(200);
    const after = await token(w, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: CLIENT_ID,
    });
    expect(after.status).toBe(400);
  });

  it("accepts any port on the registered loopback redirect, nothing else", async () => {
    const w = await world();
    const { browser } = await signedInWithCode(w);
    const anyPort = "http://127.0.0.1:61234/callback";
    const ok = await codeFrom(browser, anyPort);
    const { base, params } = callback(ok.location);
    expect(base).toBe(anyPort);
    const res = await token(w, {
      grant_type: "authorization_code",
      code: params.get("code") ?? "",
      redirect_uri: anyPort,
      client_id: CLIENT_ID,
      code_verifier: ok.p.verifier,
    });
    expect(res.status).toBe(200);

    for (const uri of [
      "http://localhost:61234/callback",
      "http://127.0.0.1:61234/other",
      `${SCHEME_REDIRECT}/`,
      "net.ubuntusoftware.remysport:/oauth/other",
      "net.ubuntusoftware.evil:/oauth/callback",
    ]) {
      const refused = await codeFrom(browser, uri);
      expect(refused.location.startsWith(uri)).toBe(false);
      expect(refused.location).not.toContain("code=");
    }
  });

  it("requires PKCE S256: no challenge or plain gets an error, not a code", async () => {
    const w = await world();
    const { browser } = await signedInWithCode(w);

    const none = await browser.send(authorizePath({}));
    const noneCb = callback(none.headers.get("location") ?? "");
    expect(noneCb.base).toBe(SCHEME_REDIRECT);
    expect(noneCb.params.get("error")).toBe("invalid_request");
    expect(noneCb.params.get("error_description")).toBe("pkce is required for public clients");
    expect(noneCb.params.has("code")).toBe(false);

    const plain = await browser.send(
      authorizePath({ code_challenge: pkce().verifier, code_challenge_method: "plain" }),
    );
    expect(plain.headers.get("location") ?? "").not.toContain("code=");
  });

  it("refuses the code without the right verifier, or with a secret", async () => {
    const w = await world();
    const { browser } = await signedInWithCode(w);
    const cases: Array<(code: string, verifier: string) => Record<string, string>> = [
      (code) => ({ code, code_verifier: pkce().verifier }),
      (code) => ({ code }),
      (code, verifier) => ({ code, code_verifier: verifier, client_secret: "guess" }),
      (code, verifier) => ({ code, code_verifier: verifier, redirect_uri: LOOPBACK_REDIRECT }),
    ];
    for (const form of cases) {
      const got = await codeFrom(browser);
      const code = callback(got.location).params.get("code") ?? "";
      expect(code).not.toBe("");
      const res = await token(w, {
        grant_type: "authorization_code",
        redirect_uri: SCHEME_REDIRECT,
        client_id: CLIENT_ID,
        ...form(code, got.p.verifier),
      });
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  });
});

async function registerNative(w: World, clientId: string, extra: { skipConsent?: boolean } = {}) {
  return registerClient(
    w.db,
    RegisterClientInputSchema.parse({
      clientId,
      name: clientId,
      applicationType: "native",
      redirectUris: [SCHEME_REDIRECT],
      ...extra,
    }),
    ADMIN,
    META,
  );
}

async function skipConsentOf(w: World, clientId: string): Promise<boolean | undefined> {
  const { clients } = await listClients(w.db);
  return clients.find((c) => c.clientId === clientId)?.skipConsent;
}

describe("consent for native clients (plans/native-apps.md)", () => {
  it("a new native client asks for consent unless the admin says otherwise; web still skips", async () => {
    const w = await world();
    await registerNative(w, "asks-by-default");
    expect(await skipConsentOf(w, "asks-by-default")).toBe(false);
    await registerNative(w, "first-party-app", { skipConsent: true });
    expect(await skipConsentOf(w, "first-party-app")).toBe(true);
    await registerClient(
      w.db,
      RegisterClientInputSchema.parse({
        clientId: "a-site",
        name: "A site",
        redirectUris: ["https://a-site.example/cb"],
      }),
      ADMIN,
      META,
    );
    expect(await skipConsentOf(w, "a-site")).toBe(true);
  });

  it("an existing native client keeps its setting unless re-registered with one", async () => {
    const w = await world();
    // Re-sync (bun run admin clients register / register:client) without skipConsent: kept.
    await registerNative(w, CLIENT_ID);
    expect(await skipConsentOf(w, CLIENT_ID)).toBe(true);
    await registerNative(w, CLIENT_ID, { skipConsent: false });
    expect(await skipConsentOf(w, CLIENT_ID)).toBe(false);
    await registerNative(w, CLIENT_ID);
    expect(await skipConsentOf(w, CLIENT_ID)).toBe(false);
  });

  it("shows the consent screen before the app gets a code, then gives the code on accept", async () => {
    const w = await world();
    await registerNative(w, "asks-app");
    const browser = new Browser(w);
    const p = pkce();
    const start = await browser.send(
      authorizePath({
        client_id: "asks-app",
        code_challenge: p.challenge,
        code_challenge_method: "S256",
      }),
    );
    const signInUrl = new URL(start.headers.get("location") ?? "", BASE);
    const afterSignIn = new URL(await browser.signIn(USER, signInUrl.search.slice(1)), BASE);
    // Signed in, but no code yet: another app claiming the scheme would stop here too.
    expect(afterSignIn.pathname).toBe("/consent");
    expect(afterSignIn.searchParams.get("client_id")).toBe("asks-app");
    const accepted = await browser.postJson("/oauth2/consent", {
      accept: true,
      oauth_query: afterSignIn.search.slice(1),
    });
    const landed = callback(z.object({ url: z.string() }).parse(await accepted.json()).url);
    expect(landed.base).toBe(SCHEME_REDIRECT);
    expect(landed.params.get("code")).toBeTruthy();
  });
});
