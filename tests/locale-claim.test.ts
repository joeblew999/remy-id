// The person's language through sign-in, and out to apps as the OIDC `locale` claim
// (plans/languages.md; plans/remy-sport-on-remy-id.md gaps 1 and 6). Runs remy-id's REAL Better
// Auth config (src/auth.ts) over the production D1 schema on node:sqlite and drives it over HTTP
// like a browser and an app: the app's ui_locales reaches the sign-in page, the code email is in
// the sign-in page's language, a new account keeps that language, and the id_token and userinfo
// carry it as `locale` with the profile scope (and only then).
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
import type { D1DatabaseLike } from "../src/lib/admin";
import { SIGNIN_LOCALE_COOKIE } from "../src/lib/locale";
import { storedTokenHash } from "../src/lib/staff-gate";
import { m } from "../src/paraglide/messages.js";

// src/auth.ts sends the sign-in code with void/email and audits through void's waitUntil, which
// both need the Worker's request scope: stand-ins that keep the email and run the promise.
const mail = vi.hoisted(() => ({
  sent: new Array<{ to: string; subject: string; text: string }>(),
}));
vi.mock("void", () => ({ waitUntil: (promise: Promise<unknown>) => promise }));
vi.mock("void/email", () => ({
  sendEmail: async (message: { to: string; subject: string; text: string }) => {
    mail.sent.push(message);
    return { ok: true };
  },
}));

const BASE = "http://localhost:5198";
const SECRET = "locale-claim-test-secret-0123456789abcdefghijklmn";
const MIGRATIONS = new URL("../src/db/migrations/", import.meta.url);
const ALL_SCOPES = "openid profile email offline_access";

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

interface Client {
  clientId: string;
  secret: string;
  redirectUri: string;
}

/** A web client as cli/register-client.ts makes it (hashed secret, PKCE, client_secret_post). */
async function insertClient(sqlite: DatabaseSync, clientId: string): Promise<Client> {
  const secret = randomBytes(24).toString("base64url");
  const redirectUri = `https://${clientId}.example/callback`;
  const now = Date.now();
  sqlite
    .prepare(
      `INSERT INTO oauthClient (
        id, clientId, clientSecret, disabled, skipConsent, enableEndSession, scopes,
        clientCredentialsScopes, createdAt, updatedAt, name, redirectUris, postLogoutRedirectUris,
        tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes, requirePKCE,
        dpopBoundAccessTokens
      ) VALUES (?, ?, ?, 0, 1, 1, ?, '[]', ?, ?, ?, ?, '[]', 'client_secret_post', 'web',
        '["authorization_code","refresh_token"]', '["code"]', 1, 0)`,
    )
    .run(
      crypto.randomUUID(),
      clientId,
      await storedTokenHash(secret),
      JSON.stringify(ALL_SCOPES.split(" ")),
      now,
      now,
      clientId,
      JSON.stringify([redirectUri]),
    );
  return { clientId, secret, redirectUri };
}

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

/** Loaded through a non-literal specifier, as tests/staff-gate.test.ts explains. */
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

type TestEnv = { BETTER_AUTH_SECRET: string; ADMIN_EMAILS: string; DB: D1DatabaseLike };

async function world() {
  const sqlite = freshSqlite();
  const env: TestEnv = { BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: "", DB: d1(sqlite) };
  const authConfig = await loadAuthConfig();
  const options = authConfig({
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
  return { sqlite, auth, app: await insertClient(sqlite, "remy-sport") };
}

type World = Awaited<ReturnType<typeof world>>;

/** A browser: keeps the cookies remy-id sets, plus any the page sets (the sign-in language). */
class Browser {
  readonly cookies = new Map<string, string>();

  constructor(
    readonly w: World,
    readonly acceptLanguage = "en-US,en;q=0.9",
  ) {}

  async send(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", BASE);
    headers.set("accept-language", this.acceptLanguage);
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
      const [pair = ""] = cookie.split(";");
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

  /**
   * Email-code sign-in as the /sign-in page does it: the page in `pageLocale` hands its language
   * over (src/lib/i18n.ts handOverSignInLocale) before sending the code.
   */
  async signIn(email: string, pageLocale?: string, oauthQuery?: string) {
    mail.sent.length = 0;
    if (pageLocale) {
      this.cookies.set(SIGNIN_LOCALE_COOKIE, pageLocale);
    }
    const sent = await this.postJson("/email-otp/send-verification-otp", {
      email,
      type: "sign-in",
    });
    expect(sent.status).toBe(200);
    const message = mail.sent.find((x) => x.to === email);
    const otp = /\d{6}/.exec(message?.text ?? "")?.[0] ?? "";
    expect(otp).toMatch(/^\d{6}$/);
    const res = await this.postJson("/sign-in/email-otp", {
      email,
      otp,
      ...(oauthQuery ? { oauth_query: oauthQuery } : null),
    });
    expect(res.status).toBe(200);
    return { otp, message, res };
  }
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizePath(
  client: Client,
  challenge: string,
  scope: string,
  extra: Record<string, string> = {},
) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope,
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...extra,
  });
  return `/oauth2/authorize?${query.toString()}`;
}

function location(res: Response): URL {
  return new URL(res.headers.get("location") ?? "", BASE);
}

const TokensSchema = z.object({ access_token: z.string(), id_token: z.string() });
const ClaimsSchema = z.looseObject({ sub: z.string(), locale: z.string().optional() });

function jwtClaims(token: string): z.infer<typeof ClaimsSchema> {
  const [, payload = ""] = token.split(".");
  return ClaimsSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
}

/** A signed-in browser's app sign-in: authorize (skip-consent client), redeem, read userinfo. */
async function appSignIn(browser: Browser, scope: string) {
  const { app } = browser.w;
  const p = pkce();
  const res = await browser.send(authorizePath(app, p.challenge, scope));
  expect(res.status).toBe(302);
  const code = location(res).searchParams.get("code") ?? "";
  expect(code).toBeTruthy();
  const tokenRes = await browser.w.auth.handler(
    new Request(`${BASE}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: app.clientId,
        client_secret: app.secret,
        grant_type: "authorization_code",
        code,
        redirect_uri: app.redirectUri,
        code_verifier: p.verifier,
      }),
    }),
  );
  expect(tokenRes.status).toBe(200);
  const tokens = TokensSchema.parse(await tokenRes.json());
  const userinfoRes = await browser.w.auth.handler(
    new Request(`${BASE}/api/auth/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }),
  );
  expect(userinfoRes.status).toBe(200);
  return {
    idToken: jwtClaims(tokens.id_token),
    userinfo: ClaimsSchema.parse(await userinfoRes.json()),
  };
}

const LocaleRowSchema = z.object({ locale: z.string().nullable() }).optional();

function savedLocaleOf(w: World, email: string): string | null {
  const row = w.sqlite.prepare('SELECT locale FROM "user" WHERE email = ?').get(email);
  return LocaleRowSchema.parse(row)?.locale ?? null;
}

describe("ui_locales reaches the sign-in page", () => {
  it("is in the /sign-in query Better Auth sends the browser to, with the rest of the request", async () => {
    const w = await world();
    const browser = new Browser(w);
    const res = await browser.send(
      authorizePath(w.app, pkce().challenge, ALL_SCOPES, { ui_locales: "th en" }),
    );
    expect(res.status).toBe(302);
    const to = location(res);
    expect(to.pathname).toBe("/sign-in");
    expect(to.searchParams.get("ui_locales")).toBe("th en");
    expect(to.searchParams.get("sig")).toBeTruthy();
  });
});

describe("the sign-in code email", () => {
  it("says the code works for 10 minutes in every language, as src/auth.ts makes it", async () => {
    const mod: unknown = await import(/* @vite-ignore */ AUTH_CONFIG_MODULE);
    const minutes =
      typeof mod === "object" && mod !== null && "CODE_MINUTES" in mod ? mod.CODE_MINUTES : null;
    expect(minutes).toBe(10);
  });

  it("is written in the sign-in page's language", async () => {
    const w = await world();
    const { otp, message } = await new Browser(w).signIn("somchai@remy-id.test", "th");
    expect(message?.subject).toBe(m.email_otp_subject({ otp }, { locale: "th" }));
    expect(message?.text).toBe(
      m.email_otp_body(
        { otp, purpose: m.email_otp_purpose_sign_in({}, { locale: "th" }) },
        { locale: "th" },
      ),
    );
    expect(message?.subject).not.toBe(m.email_otp_subject({ otp }, { locale: "en" }));
  });

  it("falls back to the browser's language, then English", async () => {
    const w = await world();
    const arabic = await new Browser(w, "ar-SA,ar;q=0.9").signIn("layla@remy-id.test");
    expect(arabic.message?.subject).toBe(
      m.email_otp_subject({ otp: arabic.otp }, { locale: "ar" }),
    );
    const other = await new Browser(w, "tlh").signIn("worf@remy-id.test");
    expect(other.message?.subject).toBe(m.email_otp_subject({ otp: other.otp }, { locale: "en" }));
  });
});

describe("the account's saved language", () => {
  it("is the sign-in page's language when a new account signs in", async () => {
    const w = await world();
    await new Browser(w, "en").signIn("somchai@remy-id.test", "th");
    expect(savedLocaleOf(w, "somchai@remy-id.test")).toBe("th");
  });

  it("is set on the next sign-in for an account that has none, and then kept", async () => {
    const w = await world();
    await new Browser(w).signIn("old@remy-id.test", "de");
    w.sqlite.prepare('UPDATE "user" SET locale = NULL WHERE email = ?').run("old@remy-id.test");

    await new Browser(w).signIn("old@remy-id.test", "fr");
    expect(savedLocaleOf(w, "old@remy-id.test")).toBe("fr");

    // Signing in from a page in another language does not overwrite a saved choice.
    await new Browser(w).signIn("old@remy-id.test", "ja");
    expect(savedLocaleOf(w, "old@remy-id.test")).toBe("fr");
  });

  it("cannot be set through Better Auth's own update-user endpoint", async () => {
    const w = await world();
    const browser = new Browser(w);
    await browser.signIn("somchai@remy-id.test", "th");
    await browser.postJson("/update-user", { locale: "ru" });
    expect(savedLocaleOf(w, "somchai@remy-id.test")).toBe("th");
  });
});

describe("the OIDC locale claim", () => {
  it("is in the id_token and userinfo with the profile scope", async () => {
    const w = await world();
    const browser = new Browser(w);
    await browser.signIn("mei@remy-id.test", "zh-TW");

    const { idToken, userinfo } = await appSignIn(browser, "openid profile email");

    expect(idToken.locale).toBe("zh-TW");
    expect(userinfo.locale).toBe("zh-TW");
    expect(userinfo.sub).toBe(idToken.sub);
  });

  it("is left out without the profile scope", async () => {
    const w = await world();
    const browser = new Browser(w);
    await browser.signIn("mei@remy-id.test", "zh-TW");

    const { idToken, userinfo } = await appSignIn(browser, "openid email");

    expect(idToken.locale).toBeUndefined();
    expect(userinfo.locale).toBeUndefined();
  });

  it("is left out when the account has no saved language", async () => {
    const w = await world();
    const browser = new Browser(w);
    await browser.signIn("nobody@remy-id.test", "th");
    w.sqlite.prepare('UPDATE "user" SET locale = NULL').run();

    const { idToken, userinfo } = await appSignIn(browser, "openid profile email");

    expect(idToken.locale).toBeUndefined();
    expect(userinfo.locale).toBeUndefined();
  });

  it("is advertised in the discovery document", async () => {
    const w = await world();
    const res = await w.auth.handler(
      new Request(`${BASE}/api/auth/.well-known/openid-configuration`),
    );
    expect(res.status).toBe(200);
    const doc = z.object({ claims_supported: z.array(z.string()) }).parse(await res.json());
    expect(doc.claims_supported).toContain("locale");
  });
});
