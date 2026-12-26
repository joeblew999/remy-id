// A whole remy-id for tests: the REAL Better Auth config (server/auth.ts, with its hooks, emailOTP,
// jwt and oauth-provider options) over Void's local D1 (tests/_env.ts, every migration applied),
// driven over HTTP like a browser and an app would. Each request runs in its own Void request scope
// (fx.run), so `waitUntil` work finishes before the response is read; mail is captured by
// void/email/testing. Nothing is mocked.
import { createHash, randomBytes } from "node:crypto";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createDb } from "void/db";
import { createEmailTestHarness } from "void/email/testing";
import type { EmailTestHarness } from "void/email/testing";
import { adapterSchema } from "../.void/better-auth-schema";
import type { D1DatabaseLike } from "../cli/cloudflare/d1";
import { setClientFirstParty, setClientStaffOnly } from "../server/lib/admin/policy";
import { storedTokenHash } from "../server/lib/admin/staff-gate";
import { TEST_SECRET, exec } from "./_env";
import type { Fixture, TestWorkerEnv } from "./_env";

export const BASE = "http://localhost:5199";
export const ISSUER = `${BASE}/api/auth`;
export const SECRET = TEST_SECRET;
export const SCOPE = "openid profile email offline_access";

/** The mail remy-id sent, captured by Void's email test harness (create it per test or file). */
export class Mailbox {
  private readonly harness: EmailTestHarness = createEmailTestHarness();

  /** Every captured message, as { to, text }. */
  get sent(): Array<{ to: string; text: string; subject: string }> {
    return this.harness.messages.map((m) => ({
      to: m.to[0]?.email ?? "",
      text: m.text ?? "",
      subject: m.subject,
    }));
  }

  clear(): void {
    this.harness.clear();
  }

  dispose(): void {
    this.harness.dispose();
  }
}

export interface Client {
  clientId: string;
  secret: string;
  redirectUri: string;
}

/** A web client as cli/register-client.ts makes it (hashed secret, PKCE, client_secret_post). */
export async function insertClient(
  db: D1DatabaseLike,
  clientId: string,
  options: { staffOnly?: boolean; skipConsent?: boolean; name?: string; firstParty?: boolean } = {},
): Promise<Client> {
  const secret = randomBytes(24).toString("base64url");
  const redirectUri = `https://${clientId}.example/callback`;
  const now = Date.now();
  await exec(
    db,
    `INSERT INTO oauthClient (
        id, clientId, clientSecret, disabled, skipConsent, enableEndSession, scopes,
        clientCredentialsScopes, createdAt, updatedAt, name, redirectUris, postLogoutRedirectUris,
        tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes, requirePKCE,
        dpopBoundAccessTokens
      ) VALUES (?, ?, ?, 0, ?, 1, ?, '[]', ?, ?, ?, ?, '[]', 'client_secret_post', 'web',
        '["authorization_code","refresh_token"]', '["code"]', 1, 0)`,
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
  await setClientStaffOnly(clientId, options.staffOnly ?? false);
  if (options.firstParty !== undefined) {
    await setClientFirstParty(clientId, options.firstParty);
  }
  return { clientId, secret, redirectUri };
}

/** src/auth.ts's default export: the config function Void calls per request. */
type AuthConfigFactory = (ctx: {
  defaults: BetterAuthOptions;
  env: TestEnv;
  dialect: "sqlite";
  origin: string;
}) => BetterAuthOptions;

function isAuthConfigFactory(value: unknown): value is AuthConfigFactory {
  return typeof value === "function";
}

/**
 * The real src/auth.ts, loaded through a non-literal specifier: TypeScript then leaves its types
 * out of the tests program (its `void/email` import would add @cloudflare/workers-types, whose
 * `declare var Buffer: any` turns every test's Buffer into `any`).
 */
const AUTH_CONFIG_MODULE = "../server/auth.ts";

async function loadAuthConfig(): Promise<AuthConfigFactory> {
  const mod: unknown = await import(/* @vite-ignore */ AUTH_CONFIG_MODULE);
  const factory: unknown =
    typeof mod === "object" && mod !== null && "default" in mod ? mod.default : null;
  if (!isAuthConfigFactory(factory)) {
    throw new Error("server/auth.ts has no default config function");
  }
  return factory;
}

/** The Worker env src/auth.ts reads (BETTER_AUTH_SECRET, ADMIN_EMAILS, the D1 binding). */
export interface TestEnv extends TestWorkerEnv {
  BETTER_AUTH_SECRET: string;
  ADMIN_EMAILS: string;
}

/** One remy-id over the file's test env; ADMIN_EMAILS lives in `env` and can change between requests. */
export async function authWorld(
  fx: Fixture,
  adminEmails: string,
  /** More Worker secrets for this world, e.g. the Apple settings (tests/apple-auth.test.ts). */
  extraEnv: Readonly<Record<string, string>> = {},
  /** Where this remy-id runs: BASE is a local one (http://localhost); pass an https origin for production rules. */
  base: string = BASE,
) {
  const env: TestEnv = {
    ...fx.env,
    ...extraEnv,
    ADMIN_EMAILS: adminEmails,
    BETTER_AUTH_SECRET: SECRET,
  };
  const authConfig = await loadAuthConfig();
  const options = authConfig({
    defaults: {
      secret: SECRET,
      baseURL: base,
      database: drizzleAdapter(createDb(fx.db), { provider: "sqlite", schema: adapterSchema }),
    },
    env,
    dialect: "sqlite",
    origin: base,
  });
  // Rate limits are production settings, not what is under test here.
  const auth = betterAuth({
    ...options,
    rateLimit: { enabled: false },
    logger: { disabled: true },
  });
  /** Handles `request` in its own Void request scope, as the Worker would. */
  const handle = (request: Request): Promise<Response> => fx.run(() => auth.handler(request));
  return { env, db: fx.db, auth, handle, base, run: <T>(fn: () => T | Promise<T>) => fx.run(fn) };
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
    const res = await this.w.handle(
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
    this.mail.clear();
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
  return w.handle(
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
