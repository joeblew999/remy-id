// A whole remy-id for tests: the REAL Better Auth config (src/auth.ts, with its hooks, emailOTP,
// jwt and oauth-provider options) over the production D1 schema (src/db/migrations) on
// node:sqlite, driven over HTTP like a browser and an app would. Same approach as
// tests/staff-gate.test.ts. The caller mocks `void` and `void/email` (see MAIL_MOCK below).
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { AsyncRemoteCallback } from "drizzle-orm/sqlite-proxy";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { adapterSchema } from "../.void/better-auth-schema";
import type { D1DatabaseLike } from "../src/lib/admin";
import { setClientStaffOnly } from "../src/lib/policy";
import { storedTokenHash } from "../src/lib/staff-gate";

export const BASE = "http://localhost:5199";
export const ISSUER = `${BASE}/api/auth`;
export const SECRET = "identity-lifecycle-test-secret-0123456789abcdefghij";
export const SCOPE = "openid profile email offline_access";
const MIGRATIONS = new URL("../src/db/migrations/", import.meta.url);

/** Emails the mocked `void/email` received (the test file's vi.mock pushes into it). */
export interface Mailbox {
  sent: Array<{ to: string; text: string }>;
}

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

export function freshSqlite(): DatabaseSync {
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
export function d1(sqlite: DatabaseSync): D1DatabaseLike {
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

export interface Client {
  clientId: string;
  secret: string;
  redirectUri: string;
}

/** A web client as cli/register-client.ts makes it (hashed secret, PKCE, client_secret_post). */
export async function insertClient(
  sqlite: DatabaseSync,
  clientId: string,
  options: { staffOnly?: boolean; skipConsent?: boolean; name?: string } = {},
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
      (options.skipConsent ?? true) ? 1 : 0,
      JSON.stringify(SCOPE.split(" ")),
      now,
      now,
      options.name ?? clientId,
      JSON.stringify([redirectUri]),
    );
  await setClientStaffOnly(d1(sqlite), clientId, options.staffOnly ?? false);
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
 * out of the tests program (its `void/email` import would add @cloudflare/workers-types, whose
 * `declare var Buffer: any` turns every test's Buffer into `any`).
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
export type TestEnv = { BETTER_AUTH_SECRET: string; ADMIN_EMAILS: string; DB: D1DatabaseLike };

/** One remy-id; ADMIN_EMAILS lives in `env` and can change between requests. */
export async function authWorld(
  adminEmails: string,
  /** More Worker secrets for this world, e.g. the Apple settings (tests/apple-auth.test.ts). */
  extraEnv: Readonly<Record<string, string>> = {},
  /** Where this remy-id runs: BASE is a local one (http://localhost); pass an https origin for production rules. */
  base: string = BASE,
) {
  const sqlite = freshSqlite();
  const env: TestEnv = Object.assign(
    { BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: adminEmails, DB: d1(sqlite) },
    extraEnv,
  );
  const authConfig = await loadAuthConfig();
  const options = authConfig({
    defaults: { secret: SECRET, baseURL: base, database: drizzleOver(sqlite) },
    env,
    dialect: "sqlite",
    request: new Request(base),
  });
  // Rate limits are production settings, not what is under test here.
  const auth = betterAuth({
    ...options,
    rateLimit: { enabled: false },
    logger: { disabled: true },
  });
  return { sqlite, env, db: env.DB, auth, base };
}

export type AuthWorld = Awaited<ReturnType<typeof authWorld>>;

/** A browser: keeps the cookies remy-id sets. */
export class Browser {
  readonly cookies = new Map<string, string>();

  constructor(
    readonly w: AuthWorld,
    readonly mail: Mailbox,
  ) {}

  async send(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", this.w.base);
    if (this.cookies.size > 0) {
      headers.set(
        "cookie",
        [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    }
    const res = await this.w.auth.handler(
      new Request(`${this.w.base}/api/auth${path}`, { ...init, headers, redirect: "manual" }),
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

  /** Email-code sign-in as the /sign-in page does it. */
  async signIn(email: string): Promise<Response> {
    this.mail.sent.length = 0;
    const sent = await this.postJson("/email-otp/send-verification-otp", {
      email,
      type: "sign-in",
    });
    if (sent.status !== 200) {
      throw new Error(`send-verification-otp answered ${sent.status}`);
    }
    const otp = /\d{6}/.exec(this.mail.sent.find((m) => m.to === email)?.text ?? "")?.[0] ?? "";
    return this.postJson("/sign-in/email-otp", { email, otp });
  }
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function pkce(): Pkce {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function authorizePath(client: Client, p: Pkce): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope: SCOPE,
    state: "state-123",
    code_challenge: p.challenge,
    code_challenge_method: "S256",
  });
  return `/oauth2/authorize?${query.toString()}`;
}

export function location(res: Response): URL {
  return new URL(res.headers.get("location") ?? "", BASE);
}

export function tokenRequest(
  w: AuthWorld,
  client: Client,
  params: Record<string, string>,
): Promise<Response> {
  return w.auth.handler(
    new Request(`${w.base}/api/auth/oauth2/token`, {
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

export function redeem(w: AuthWorld, client: Client, code: string, p: Pkce): Promise<Response> {
  return tokenRequest(w, client, {
    grant_type: "authorization_code",
    code,
    redirect_uri: client.redirectUri,
    code_verifier: p.verifier,
  });
}

/** A code for a skip-consent `client` from a browser that is already signed in, or null. */
export async function codeFor(browser: Browser, client: Client, p: Pkce): Promise<string | null> {
  const res = await browser.send(authorizePath(client, p));
  return res.status === 302 ? location(res).searchParams.get("code") : null;
}

/** The refresh token in a token response body. */
export function refreshTokenOf(body: unknown): string {
  return typeof body === "object" && body !== null && "refresh_token" in body
    ? String(body.refresh_token)
    : "";
}
