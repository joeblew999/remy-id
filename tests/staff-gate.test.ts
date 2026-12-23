// Staff-only OAuth clients (production: remy-workforce, remy-id-mcp) must never give a non-staff
// user a code or tokens. These tests run remy-id's REAL Better Auth config (src/auth.ts, with its
// hooks, emailOTP, jwt and oauth-provider options) over the production D1 schema on node:sqlite,
// and drive it over HTTP like a browser and an app would: sign in with an email code, authorize,
// consent, redeem the code, refresh. The first test is the bug that shipped: someone already
// signed in (the usual case) got a code, because the old gate read the session before Better Auth
// had loaded it.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { AsyncRemoteCallback } from "drizzle-orm/sqlite-proxy";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { describe, expect, it, vi } from "vite-plus/test";
import { adapterSchema } from "../.void/better-auth-schema";
import type { D1DatabaseLike } from "../src/lib/admin";
import { setClientStaffOnly } from "../src/lib/policy";
import {
  STAFF_ONLY_DENIED_ACTION,
  STAFF_ONLY_MESSAGE,
  storedTokenHash,
} from "../src/lib/staff-gate";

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

const BASE = "http://localhost:5199";
const ISSUER = `${BASE}/api/auth`;
const SECRET = "staff-gate-test-secret-0123456789abcdefghijklmnop";
const STAFF = "admin@remy-id.test";
const USER = "user@remy-id.test";
const SCOPE = "openid profile email offline_access";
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

interface Client {
  clientId: string;
  secret: string;
  redirectUri: string;
}

/** A web client as cli/register-client.ts makes it (hashed secret, PKCE, client_secret_post). */
async function insertClient(
  sqlite: DatabaseSync,
  clientId: string,
  options: { staffOnly: boolean; skipConsent: boolean },
): Promise<Client> {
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
      ) VALUES (?, ?, ?, 0, ?, 1, ?, '[]', ?, ?, ?, ?, '[]', 'client_secret_post', 'web',
        '["authorization_code","refresh_token"]', '["code"]', 1, 0)`,
    )
    .run(
      crypto.randomUUID(),
      clientId,
      await storedTokenHash(secret),
      options.skipConsent ? 1 : 0,
      JSON.stringify(SCOPE.split(" ")),
      now,
      now,
      clientId,
      JSON.stringify([redirectUri]),
    );
  await setClientStaffOnly(d1(sqlite), clientId, options.staffOnly);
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

/**
 * The real src/auth.ts, loaded through a non-literal specifier: TypeScript then leaves its types
 * out of the tests program. Its `void/email` import would add @cloudflare/workers-types, whose
 * `declare var Buffer: any` turns every test's Buffer into `any` (and fails type-aware lint).
 */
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

/** The Worker env src/auth.ts reads (BETTER_AUTH_SECRET, ADMIN_EMAILS, the D1 binding). */
type TestEnv = { BETTER_AUTH_SECRET: string; ADMIN_EMAILS: string; DB: D1DatabaseLike };

/** One remy-id with three apps; ADMIN_EMAILS lives in `env` and can change between requests. */
async function world() {
  const sqlite = freshSqlite();
  const env: TestEnv = {
    BETTER_AUTH_SECRET: SECRET,
    ADMIN_EMAILS: STAFF,
    DB: d1(sqlite),
  };
  const authConfig = await loadAuthConfig();
  const options = authConfig({
    defaults: { secret: SECRET, baseURL: BASE, database: drizzleOver(sqlite) },
    env,
    dialect: "sqlite",
    request: new Request(BASE),
  });
  // Rate limits are production settings, not what is under test here.
  const auth = betterAuth({
    ...options,
    rateLimit: { enabled: false },
    logger: { disabled: true },
  });
  return {
    sqlite,
    env,
    auth,
    staffApp: await insertClient(sqlite, "staff-app", { staffOnly: true, skipConsent: true }),
    openApp: await insertClient(sqlite, "open-app", { staffOnly: false, skipConsent: true }),
    staffConsentApp: await insertClient(sqlite, "staff-consent-app", {
      staffOnly: true,
      skipConsent: false,
    }),
  };
}

type World = Awaited<ReturnType<typeof world>>;

/** A browser: keeps the cookies remy-id sets. */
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

  /** Email-code sign-in as the /sign-in page does it (with the signed OAuth query, if any). */
  async signIn(email: string, oauthQuery?: string): Promise<Response> {
    mail.sent.length = 0;
    const sent = await this.postJson("/email-otp/send-verification-otp", {
      email,
      type: "sign-in",
    });
    expect(sent.status).toBe(200);
    const otp = /\d{6}/.exec(mail.sent.find((m) => m.to === email)?.text ?? "")?.[0] ?? "";
    expect(otp).toMatch(/^\d{6}$/);
    return this.postJson("/sign-in/email-otp", {
      email,
      otp,
      ...(oauthQuery ? { oauth_query: oauthQuery } : null),
    });
  }
}

interface Pkce {
  verifier: string;
  challenge: string;
}

function pkce(): Pkce {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizePath(client: Client, p: Pkce, extra: Record<string, string> = {}): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope: SCOPE,
    state: "state-123",
    code_challenge: p.challenge,
    code_challenge_method: "S256",
    ...extra,
  });
  return `/oauth2/authorize?${query.toString()}`;
}

function location(res: Response): URL {
  return new URL(res.headers.get("location") ?? "", BASE);
}

function tokenRequest(w: World, client: Client, params: Record<string, string>): Promise<Response> {
  return w.auth.handler(
    new Request(`${BASE}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.secret,
        ...params,
      }),
    }),
  );
}

async function redeem(w: World, client: Client, code: string, p: Pkce): Promise<Response> {
  return tokenRequest(w, client, {
    grant_type: "authorization_code",
    code,
    redirect_uri: client.redirectUri,
    code_verifier: p.verifier,
  });
}

async function signedInBrowser(w: World, email: string): Promise<Browser> {
  const browser = new Browser(w);
  expect((await browser.signIn(email)).status).toBe(200);
  return browser;
}

/** A code for `client` from a browser that is already signed in (skip-consent clients). */
async function codeFor(browser: Browser, client: Client, p: Pkce): Promise<string> {
  const res = await browser.send(authorizePath(client, p));
  expect(res.status).toBe(302);
  const code = location(res).searchParams.get("code");
  expect(code).toBeTruthy();
  return code ?? "";
}

function deniedAudits(w: World) {
  return w.sqlite
    .prepare("SELECT actorEmail, target, detail FROM audit_log WHERE action = ? ORDER BY rowid")
    .all(STAFF_ONLY_DENIED_ACTION);
}

function authorizationCodesIssued(w: World): number {
  return w.sqlite
    .prepare("SELECT value FROM verification")
    .all()
    .filter((row) => String(row.value).includes('"type":"authorization_code"')).length;
}

function expectAccessDenied(url: URL, client: Client): void {
  expect(`${url.origin}${url.pathname}`).toBe(client.redirectUri);
  expect(url.searchParams.get("error")).toBe("access_denied");
  expect(url.searchParams.get("error_description")).toBe(STAFF_ONLY_MESSAGE);
  expect(url.searchParams.get("state")).toBe("state-123");
  expect(url.searchParams.get("iss")).toBe(ISSUER);
  expect(url.searchParams.has("code")).toBe(false);
}

describe("staff-only clients at /oauth2/authorize (real src/auth.ts config)", () => {
  it("sends a signed-in non-staff user back with access_denied, not a code (the shipped bug)", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);

    const res = await user.send(authorizePath(w.staffApp, pkce()));

    expect(res.status).toBe(302);
    expectAccessDenied(location(res), w.staffApp);
    expect(authorizationCodesIssued(w)).toBe(0);
    expect(deniedAudits(w)).toEqual([
      {
        actorEmail: USER,
        target: "staff-app",
        detail: "Blocked non-staff access to staff-only OAuth client",
      },
    ]);
  });

  it("does the same for prompt=none (silent sign-in)", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);

    const res = await user.send(authorizePath(w.staffApp, pkce(), { prompt: "none" }));

    expect(res.status).toBe(302);
    expectAccessDenied(location(res), w.staffApp);
    expect(authorizationCodesIssued(w)).toBe(0);
  });

  it("sends a non-staff user back with access_denied right after a fresh sign-in", async () => {
    const w = await world();
    const browser = new Browser(w);
    const toSignIn = await browser.send(authorizePath(w.staffApp, pkce()));
    expect(toSignIn.status).toBe(302);
    expect(location(toSignIn).pathname).toBe("/sign-in");

    const res = await browser.signIn(USER, location(toSignIn).search.slice(1));

    // The /sign-in page's fetch gets JSON; the oauth-provider client then navigates to `url`.
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ redirect: true });
    const url = typeof body === "object" && body !== null && "url" in body ? String(body.url) : "";
    expectAccessDenied(new URL(url), w.staffApp);
    expect(authorizationCodesIssued(w)).toBe(0);
    expect(deniedAudits(w)).toHaveLength(1);
  });

  it("gives staff a code after a fresh sign-in, and when already signed in", async () => {
    const w = await world();
    const browser = new Browser(w);
    const toSignIn = await browser.send(authorizePath(w.staffApp, pkce()));
    const res = await browser.signIn(STAFF, location(toSignIn).search.slice(1));
    const body: unknown = await res.json();
    const url = typeof body === "object" && body !== null && "url" in body ? String(body.url) : "";
    expect(new URL(url).searchParams.get("code")).toBeTruthy();

    const p = pkce();
    const tokens = await redeem(w, w.staffApp, await codeFor(browser, w.staffApp, p), p);
    expect(tokens.status).toBe(200);
    expect(deniedAudits(w)).toHaveLength(0);
  });

  it("leaves open clients alone: a non-staff user gets a code and tokens", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);
    const p = pkce();

    const tokens = await redeem(w, w.openApp, await codeFor(user, w.openApp, p), p);

    expect(tokens.status).toBe(200);
    expect(deniedAudits(w)).toHaveLength(0);
  });

  it("never shows a non-staff user the consent screen, and refuses a consent they post anyway", async () => {
    const w = await world();
    // Staff: authorize → consent screen → accept → code.
    const staff = await signedInBrowser(w, STAFF);
    const toConsent = await staff.send(authorizePath(w.staffConsentApp, pkce()));
    expect(toConsent.status).toBe(302);
    expect(location(toConsent).pathname).toBe("/consent");
    const signedQuery = location(toConsent).search.slice(1);
    const accepted = await staff.postJson("/oauth2/consent", {
      accept: true,
      oauth_query: signedQuery,
    });
    expect(accepted.status).toBe(200);
    const acceptedBody: unknown = await accepted.json();
    const acceptedUrl =
      typeof acceptedBody === "object" && acceptedBody !== null && "url" in acceptedBody
        ? String(acceptedBody.url)
        : "";
    expect(new URL(acceptedUrl).searchParams.get("code")).toBeTruthy();
    const codesForStaff = authorizationCodesIssued(w);

    // Non-staff: straight back to the app, no consent screen.
    const user = await signedInBrowser(w, USER);
    const res = await user.send(authorizePath(w.staffConsentApp, pkce()));
    expect(res.status).toBe(302);
    expectAccessDenied(location(res), w.staffConsentApp);

    // Non-staff posting the (still valid) signed consent query: refused, no code.
    const posted = await user.postJson("/oauth2/consent", {
      accept: true,
      oauth_query: signedQuery,
    });
    expect(posted.status).toBe(200);
    const postedBody: unknown = await posted.json();
    const postedUrl =
      typeof postedBody === "object" && postedBody !== null && "url" in postedBody
        ? String(postedBody.url)
        : "";
    expectAccessDenied(new URL(postedUrl), w.staffConsentApp);
    expect(authorizationCodesIssued(w)).toBe(codesForStaff);
    expect(deniedAudits(w)).toHaveLength(2);
  });

  it("does not redirect to a redirect_uri the client never registered", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);

    const res = await user.send(
      authorizePath(w.staffApp, pkce(), { redirect_uri: "https://evil.example/callback" }),
    );

    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    expect(authorizationCodesIssued(w)).toBe(0);
  });

  it("fails closed: if the policy table can't be read, every client counts as staff-only", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);
    w.sqlite.exec("DROP TABLE client_policy");

    const res = await user.send(authorizePath(w.openApp, pkce()));

    expectAccessDenied(location(res), w.openApp);
  });
});

describe("staff-only clients at /oauth2/token (real src/auth.ts config)", () => {
  it("refuses to refresh once the user is no longer in ADMIN_EMAILS", async () => {
    const w = await world();
    const staff = await signedInBrowser(w, STAFF);
    const p = pkce();
    const issued = await redeem(w, w.staffApp, await codeFor(staff, w.staffApp, p), p);
    expect(issued.status).toBe(200);
    const { refresh_token: refreshToken } = z_tokens(await issued.json());

    // Still staff: refresh works (and rotates).
    const refreshed = await tokenRequest(w, w.staffApp, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    expect(refreshed.status).toBe(200);
    const { refresh_token: rotated } = z_tokens(await refreshed.json());

    w.env.ADMIN_EMAILS = "someone-else@remy-id.test";
    const refused = await tokenRequest(w, w.staffApp, {
      grant_type: "refresh_token",
      refresh_token: rotated,
    });

    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: "invalid_grant",
      error_description: STAFF_ONLY_MESSAGE,
    });
    expect(deniedAudits(w)).toEqual([
      {
        actorEmail: STAFF,
        target: "staff-app",
        detail: "Refused to refresh tokens: user is not staff, client is staff-only",
      },
    ]);
  });

  it("refuses to redeem a code issued before the user lost staff", async () => {
    const w = await world();
    const staff = await signedInBrowser(w, STAFF);
    const p = pkce();
    const code = await codeFor(staff, w.staffApp, p);

    w.env.ADMIN_EMAILS = "";
    const refused = await redeem(w, w.staffApp, code, p);

    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_grant" });
    expect(deniedAudits(w)).toHaveLength(1);
  });

  it("keeps refreshing on open clients for non-staff users", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);
    const p = pkce();
    const issued = await redeem(w, w.openApp, await codeFor(user, w.openApp, p), p);
    const { refresh_token: refreshToken } = z_tokens(await issued.json());

    const refreshed = await tokenRequest(w, w.openApp, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });

    expect(refreshed.status).toBe(200);
  });

  it("hashes refresh tokens exactly like @better-auth/oauth-provider stores them", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);
    const p = pkce();
    const issued = await redeem(w, w.openApp, await codeFor(user, w.openApp, p), p);
    const { refresh_token: refreshToken } = z_tokens(await issued.json());

    const stored = w.sqlite
      .prepare("SELECT clientId FROM oauthRefreshToken WHERE token = ?")
      .get(await storedTokenHash(refreshToken));

    expect(stored).toEqual({ clientId: "open-app" });
  });
});

/** The token response fields these tests read. */
function z_tokens(body: unknown): { refresh_token: string } {
  const token =
    typeof body === "object" && body !== null && "refresh_token" in body
      ? String(body.refresh_token)
      : "";
  expect(token).not.toBe("");
  return { refresh_token: token };
}
