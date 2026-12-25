// `bun run examples:check`: the examples in this folder, run against a local Remy ID so they can't
// rot. Not part of the gate (`bun run check`): it installs each example's own pinned dependencies
// from the network the first time.
//
// The local Remy ID is the built Worker under Void's createTestApp(), reached at its real loopback
// address (`app.url`), which Remy ID treats as a Remy ID on a developer's machine: web clients may
// use http://localhost redirects there. Each example runs as its own process, exactly as its README
// says, with only environment variables; this file plays the browser:
//
//   - node-web (openid-client on Hono): end to end, sign-in, /me, sign-out (refresh token revoked,
//     on to Remy ID's end-session).
//   - nextjs-authjs (Auth.js on Next.js): `next build`, `next start`, then end to end like node-web,
//     through Auth.js's own callback (/api/auth/callback/remy-id) and a sign-out POST.
//   - browser-bff (a page and its backend for frontend, openid-client on Hono): end to end through
//     the page's own calls: sign-in, /bff/me, a userinfo call the backend makes with the access
//     token (refreshed once when Remy ID refuses it), sign-out with the refresh token revoked. No
//     token reaches the browser, and calls without the page's CSRF header are refused.
//   - node-api (jose): a JWT access token for `api://<app>` from a real code flow is accepted; no
//     token, and an ID token, are refused.
//   - go-oidc: `go vet` and `go build`, then end to end like node-web, when Go is installed.
//   - python-authlib: a syntax check with any python3; end to end like node-web when a Python 3.11+
//     is found (REMY_ID_EXAMPLES_PYTHON, or python3.11+ on PATH), in a virtual environment made from
//     requirements.txt under the system's temporary folder.
//
// What a missing tool keeps from running is listed as skipped, unless REMY_ID_EXAMPLES_REQUIRE_ALL=1
// (as in CI): then it fails.
//
// The person signing in is a user and session row in the Worker's D1 with Better Auth's signed
// session cookie (as tests/http.test.ts does: createTestApp() captures no email). Clients are
// registered through the contract, with the signed CLI (src/lib/rpc-client.ts).
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { get as httpGet } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp } from "void/testing";
import type { TestApp } from "void/testing";
import { z } from "zod";
import { memoryBookmarks } from "../src/lib/db-bookmark";
import { createRpcClient } from "../src/lib/rpc-client";
import { toBase64 } from "../tests/_bytes";

const EXAMPLES = import.meta.dirname;
/** BETTER_AUTH_SECRET for this local Remy ID: long enough for Better Auth, never a real one. */
const SECRET = "remy-id-examples-check-secret-0123456789abcdefghijk";
/** The signed CLI acts as the first ADMIN_EMAILS entry. */
const STAFF = "staff@example.com";
const PERSON = { email: "ada@example.com", name: "Ada Lovelace" };
/** Better Auth's session cookie on an http origin (no __Secure- prefix). */
const SESSION_COOKIE = "better-auth.session_token";
const SCOPES = "openid profile email offline_access";

let app: TestApp;
let origin: string;
let issuer: string;
let personId: string;
let personCookie: string;
const children: Array<ChildProcess> = [];
const scratch = mkdtempSync(join(tmpdir(), "remy-id-examples-"));

function isD1(value: unknown): value is D1Database {
  return (
    typeof value === "object" &&
    value !== null &&
    "prepare" in value &&
    typeof value.prepare === "function" &&
    "batch" in value &&
    typeof value.batch === "function"
  );
}

function workerDb(): D1Database {
  const db: unknown = app.env.DB;
  if (!isD1(db)) {
    throw new Error("the built Worker has no D1 binding named DB");
  }
  return db;
}

/** Better Auth's signed cookie value (better-call's signCookieValue): `<value>.<base64 HMAC>`. */
async function signedCookieValue(value: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return encodeURIComponent(`${value}.${toBase64(signature)}`);
}

/** The person, signed in at Remy ID: their user id and the cookie their browser sends. */
async function signIn(): Promise<{ userId: string; cookie: string }> {
  const db = workerDb();
  const userId = `user-${crypto.randomUUID()}`;
  const token = randomBytes(24).toString("hex");
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
      )
      .bind(userId, PERSON.name, PERSON.email, now, now),
    db
      .prepare(
        "INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(`session-${crypto.randomUUID()}`, token, userId, now + 7 * 86_400_000, now, now),
  ]);
  return { userId, cookie: `${SESSION_COOKIE}=${await signedCookieValue(token)}` };
}

/** The contract, as staff, through the signed CLI. */
function staffRpc() {
  return createRpcClient(origin, {
    signWith: SECRET,
    headers: { origin },
    bookmarks: memoryBookmarks(),
  });
}

/** A port nothing listens on yet. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function onPath(command: string, versionArg = "--version"): boolean {
  return spawnSync(command, [versionArg], { stdio: "ignore" }).status === 0;
}

/**
 * A browser following a link to Remy ID with the person's cookie: its status and where it is sent.
 * Through node:http, because Node's fetch always says `sec-fetch-mode: cors`, which Remy ID answers
 * with JSON for a page's script instead of a redirect.
 */
function navigate(url: URL): Promise<{ status: number; location: string; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpGet(
      url,
      { headers: { accept: "text/html", "sec-fetch-mode": "navigate", cookie: personCookie } },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            location: response.headers.location ?? "",
            body,
          }),
        );
      },
    );
    request.on("error", reject);
  });
}

/** Runs a command to the end; throws with its output when it fails. */
function run(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string> = {},
): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${output}`);
  }
  return output;
}

interface Running {
  url: string;
  output: () => string;
}

/** Starts an example as its own process and waits until it answers at `url`. */
async function start(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string>,
  url: string,
): Promise<Running> {
  let output = "";
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${command} ${args.join(" ")} stopped (${child.exitCode}):\n${output}`);
    }
    try {
      await fetch(url, { redirect: "manual" });
      return { url, output: () => output };
    } catch {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200);
      });
    }
  }
  throw new Error(`${command} ${args.join(" ")} did not answer at ${url}:\n${output}`);
}

/** The `name=value` pairs a response sets, merged over `jar`. */
function withCookies(jar: string, response: Response): string {
  const cookies = new Map(
    jar
      .split("; ")
      .filter(Boolean)
      .map((pair) => [pair.split("=", 1)[0] ?? "", pair] as const),
  );
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(";", 1)[0] ?? "";
    const name = pair.split("=", 1)[0] ?? "";
    if (/max-age=0|expires=thu, 01 jan 1970/i.test(header) || pair === `${name}=`) {
      cookies.delete(name);
    } else {
      cookies.set(name, pair);
    }
  }
  return [...cookies.values()].join("; ");
}

function locationOf(response: Response): string {
  return response.headers.get("location") ?? "";
}

/** A web client registered through the contract, sending people back to `appUrl` + `callback`. */
async function registerWebClient(name: string, appUrl: string, callback = "/callback") {
  const result = await staffRpc().clients.register({
    name,
    applicationType: "web",
    redirectUris: [`${appUrl}${callback}`],
  });
  expect(result.outcome).toBe("created");
  if (!result.clientSecret) {
    throw new Error("a web client has a secret");
  }
  return { clientId: result.clientId, clientSecret: result.clientSecret };
}

function liveRefreshTokens(clientId: string): Promise<number> {
  return workerDb()
    .prepare("SELECT COUNT(*) AS n FROM oauthRefreshToken WHERE clientId = ? AND revoked IS NULL")
    .bind(clientId)
    .first<{ n: number }>()
    .then((row) => Number(row?.n ?? 0));
}

const PersonSchema = z.object({
  sub: z.string(),
  email: z.string().nullable(),
  name: z.string().nullable(),
});

/**
 * The browser's part with a web example at `appUrl` (node-web, go-oidc, python-authlib share the
 * routes): /login → Remy ID → /callback → /me, then /logout → Remy ID's end-session.
 */
async function signInAndOut(appUrl: string, clientId: string, running: Running): Promise<void> {
  const why = () => `${running.output()}\n${app.logs.map((log) => log.message).join("\n")}`;
  const login = await fetch(`${appUrl}/login`, { redirect: "manual" });
  expect(login.status, why()).toBe(302);
  let jar = withCookies("", login);
  const authorize = new URL(locationOf(login));
  expect(`${authorize.origin}${authorize.pathname}`).toBe(`${issuer}/oauth2/authorize`);
  expect(authorize.searchParams.get("client_id")).toBe(clientId);
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorize.searchParams.get("nonce")).toBeTruthy();
  expect(authorize.searchParams.get("state")).toBeTruthy();

  // Remy ID: the person is signed in, the web client skips consent → back with a code.
  const authorized = await navigate(authorize);
  expect(authorized.status, `${authorized.body}\n${why()}`).toBe(302);
  const callback = new URL(authorized.location);
  expect(`${callback.origin}${callback.pathname}`, authorized.location).toBe(`${appUrl}/callback`);
  expect(callback.searchParams.get("code")).toBeTruthy();
  expect(callback.searchParams.get("iss")).toBe(issuer);

  const done = await fetch(callback, { headers: { cookie: jar }, redirect: "manual" });
  expect(done.status, why()).toBe(302);
  jar = withCookies(jar, done);
  const me = await fetch(`${appUrl}/me`, { headers: { cookie: jar } });
  expect(me.status, why()).toBe(200);
  expect(PersonSchema.parse(await me.json())).toEqual({
    sub: personId,
    email: PERSON.email,
    name: PERSON.name,
  });
  expect(await liveRefreshTokens(clientId)).toBe(1);

  const logout = await fetch(`${appUrl}/logout`, { headers: { cookie: jar }, redirect: "manual" });
  expect(logout.status, why()).toBe(302);
  jar = withCookies(jar, logout);
  const endSession = new URL(locationOf(logout));
  expect(`${endSession.origin}${endSession.pathname}`).toBe(`${issuer}/oauth2/end-session`);
  expect(endSession.searchParams.get("post_logout_redirect_uri")).toBe(`${appUrl}/`);
  expect(endSession.searchParams.get("id_token_hint")).toBeTruthy();
  expect(await liveRefreshTokens(clientId), why()).toBe(0);
  expect((await fetch(`${appUrl}/me`, { headers: { cookie: jar } })).status).toBe(401);
}

/** The environment every web example reads. */
function webEnv(appUrl: string, client: { clientId: string; clientSecret: string }) {
  return {
    REMY_ID_ISSUER: issuer,
    REMY_ID_CLIENT_ID: client.clientId,
    REMY_ID_CLIENT_SECRET: client.clientSecret,
    APP_URL: appUrl,
    SESSION_SECRET: randomBytes(32).toString("hex"),
  };
}

/** `npm ci` for a Node example whose dependencies are not installed yet. */
function installNode(dir: string): void {
  if (!existsSync(join(dir, "node_modules"))) {
    run("npm", ["ci", "--no-audit", "--no-fund"], dir);
  }
}

beforeAll(async () => {
  app = await createTestApp({ vars: { BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: STAFF } });
  origin = app.url.origin;
  issuer = `${origin}/api/auth`;
  ({ userId: personId, cookie: personCookie } = await signIn());
});

afterAll(async () => {
  for (const child of children) {
    child.kill();
  }
  rmSync(scratch, { recursive: true, force: true });
  await app?.dispose();
});

describe("the local Remy ID", () => {
  it("names itself as the issuer the examples are given", async () => {
    const discovery = await fetch(`${issuer}/.well-known/openid-configuration`);
    expect(discovery.status).toBe(200);
    expect(z.object({ issuer: z.string() }).parse(await discovery.json()).issuer).toBe(issuer);
  });
});

describe("node-web: openid-client on Hono", () => {
  it("signs a person in and out", async () => {
    const dir = join(EXAMPLES, "node-web");
    installNode(dir);
    const appUrl = `http://localhost:${await freePort()}`;
    const client = await registerWebClient("Node web example", appUrl);
    const running = await start("node", ["server.js"], dir, webEnv(appUrl, client), appUrl);
    await signInAndOut(appUrl, client.clientId, running);
  });
});

/**
 * A real code flow for a web client, played without an app: the tokens Remy ID gives it, for
 * `resource` when one is named.
 */
async function codeFlow(
  client: { clientId: string; clientSecret: string },
  redirectUri: string,
  resource?: string,
) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URL(`${issuer}/oauth2/authorize`);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: redirectUri,
    scope: SCOPES,
    state: "code-flow",
    nonce: "code-flow",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(resource ? { resource } : null),
  })) {
    authorize.searchParams.set(key, value);
  }
  const authorized = await navigate(authorize);
  expect(authorized.status, authorized.body).toBe(302);
  const code = new URL(authorized.location).searchParams.get("code") ?? "";
  expect(code, authorized.location).toBeTruthy();
  const credentials = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`;
  const token = await fetch(`${issuer}/oauth2/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${btoa(credentials)}`,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      ...(resource ? { resource } : null),
    }),
  });
  expect(token.status).toBe(200);
  return z
    .object({ access_token: z.string(), id_token: z.string(), refresh_token: z.string() })
    .parse(await token.json());
}

/** A real code flow for the app's web client, asking for its resource. */
async function tokensFor(resource: string, appUrl: string) {
  const added = await staffRpc().apps.add({
    id: "notes",
    name: "Notes",
    web: { redirectUris: [`${appUrl}/callback`] },
  });
  const clientId = added.app.webClientId ?? "";
  const clientSecret = added.webClientSecret ?? "";
  expect(clientId && clientSecret).toBeTruthy();
  expect(added.config.resource).toBe(resource);
  const tokens = await codeFlow({ clientId, clientSecret }, `${appUrl}/callback`, resource);
  return { clientId, ...tokens };
}

describe("node-api: jose", () => {
  it("accepts the app's JWT access token, and refuses no token and an ID token", async () => {
    const dir = join(EXAMPLES, "node-api");
    installNode(dir);
    const resource = "api://notes";
    const tokens = await tokensFor(resource, `http://localhost:${await freePort()}`);
    expect(decodeJwt(tokens.access_token).aud).toContain(resource);
    const port = await freePort();
    const apiUrl = `http://localhost:${port}`;
    const running = await start(
      "node",
      ["server.js"],
      dir,
      { REMY_ID_ISSUER: issuer, REMY_ID_RESOURCE: resource, PORT: String(port) },
      apiUrl,
    );
    const me = (bearer?: string) =>
      fetch(`${apiUrl}/me`, bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {});
    const accepted = await me(tokens.access_token);
    expect(accepted.status, running.output()).toBe(200);
    expect(await accepted.json()).toEqual({
      sub: personId,
      clientId: tokens.clientId,
      scope: SCOPES.split(" "),
    });
    expect((await me()).status).toBe(401);
    expect((await me(tokens.id_token)).status).toBe(401);
    expect((await me(`${tokens.access_token}x`)).status).toBe(401);
  });
});

describe("nextjs-authjs: Auth.js (next-auth v5) on Next.js", () => {
  // `next build` then `next start`: the app as it runs in production, with Auth.js's production
  // rules (it trusts the host only through AUTH_URL). The build takes seconds, and `next dev`
  // would compile each route on its first request instead.
  it("signs a person in and out", async () => {
    const dir = join(EXAMPLES, "nextjs-authjs");
    installNode(dir);
    const next = join(dir, "node_modules", "next", "dist", "bin", "next");
    const quiet = { NEXT_TELEMETRY_DISABLED: "1" };
    run("node", [next, "build"], dir, quiet);
    const port = await freePort();
    const appUrl = `http://localhost:${port}`;
    const client = await registerWebClient("Next.js example", appUrl, "/api/auth/callback/remy-id");
    const running = await start(
      "node",
      [next, "start", "--port", String(port)],
      dir,
      {
        ...quiet,
        REMY_ID_ISSUER: issuer,
        REMY_ID_CLIENT_ID: client.clientId,
        REMY_ID_CLIENT_SECRET: client.clientSecret,
        AUTH_SECRET: randomBytes(32).toString("base64url"),
        AUTH_URL: appUrl,
      },
      appUrl,
    );
    const why = () => `${running.output()}\n${app.logs.map((log) => log.message).join("\n")}`;

    const login = await fetch(`${appUrl}/login`, { redirect: "manual" });
    expect(login.status, why()).toBe(302);
    let jar = withCookies("", login);
    const authorize = new URL(locationOf(login));
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${issuer}/oauth2/authorize`);
    expect(authorize.searchParams.get("client_id")).toBe(client.clientId);
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${appUrl}/api/auth/callback/remy-id`);
    expect(authorize.searchParams.get("scope")).toBe(SCOPES);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("nonce")).toBeTruthy();
    expect(authorize.searchParams.get("state")).toBeTruthy();

    const authorized = await navigate(authorize);
    expect(authorized.status, `${authorized.body}\n${why()}`).toBe(302);
    const callback = new URL(authorized.location);
    expect(`${callback.origin}${callback.pathname}`, authorized.location).toBe(
      `${appUrl}/api/auth/callback/remy-id`,
    );
    const done = await fetch(callback, { headers: { cookie: jar }, redirect: "manual" });
    expect(done.status, why()).toBe(302);
    expect(locationOf(done), why()).toBe(`${appUrl}/`);
    jar = withCookies(jar, done);

    const me = await fetch(`${appUrl}/me`, { headers: { cookie: jar } });
    expect(me.status, why()).toBe(200);
    expect(PersonSchema.parse(await me.json())).toEqual({
      sub: personId,
      email: PERSON.email,
      name: PERSON.name,
    });
    expect(await liveRefreshTokens(client.clientId)).toBe(1);

    const logout = (from: string) =>
      fetch(`${appUrl}/logout`, {
        method: "POST",
        headers: { cookie: jar, origin: from },
        redirect: "manual",
      });
    expect((await logout("https://elsewhere.example")).status).toBe(403);
    expect(await liveRefreshTokens(client.clientId)).toBe(1);
    const signedOut = await logout(appUrl);
    expect(signedOut.status, why()).toBe(303);
    jar = withCookies(jar, signedOut);
    const endSession = new URL(locationOf(signedOut));
    expect(`${endSession.origin}${endSession.pathname}`).toBe(`${issuer}/oauth2/end-session`);
    expect(endSession.searchParams.get("post_logout_redirect_uri")).toBe(`${appUrl}/`);
    expect(endSession.searchParams.get("id_token_hint")).toBeTruthy();
    expect(await liveRefreshTokens(client.clientId), why()).toBe(0);
    expect((await fetch(`${appUrl}/me`, { headers: { cookie: jar } })).status).toBe(401);
  });
});

/** Every token Remy ID issued to `clientId`, revoked ones too, as it stores them (SHA-256). */
async function issuedTokenHashes(clientId: string): Promise<Set<string>> {
  const rows = await workerDb()
    .prepare(
      "SELECT token FROM oauthAccessToken WHERE clientId = ?1 UNION ALL SELECT token FROM oauthRefreshToken WHERE clientId = ?1",
    )
    .bind(clientId)
    .all<{ token: string }>();
  return new Set(rows.results.map((row) => row.token));
}

/**
 * Whether `text` holds a JWT (an ID token, a JWT access token) or one of the opaque tokens whose
 * hashes are given (Remy ID's are 32 letters): each 32-letter window of each run of letters.
 */
function holdsToken(text: string, hashes: Set<string>): boolean {
  if (/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/.test(text)) {
    return true;
  }
  for (const letters of text.match(/[A-Za-z]{32,}/g) ?? []) {
    for (let at = 0; at + 32 <= letters.length; at += 1) {
      const hash = createHash("sha256")
        .update(letters.slice(at, at + 32))
        .digest("base64url");
      if (hashes.has(hash)) {
        return true;
      }
    }
  }
  return false;
}

function refreshTokenRows(clientId: string): Promise<number> {
  return workerDb()
    .prepare("SELECT COUNT(*) AS n FROM oauthRefreshToken WHERE clientId = ?")
    .bind(clientId)
    .first<{ n: number }>()
    .then((row) => Number(row?.n ?? 0));
}

describe("browser-bff: a page and its backend for frontend", () => {
  it("signs in, calls Remy ID through the backend, keeps every token from the browser, signs out", async () => {
    const dir = join(EXAMPLES, "browser-bff");
    installNode(dir);
    const appUrl = `http://localhost:${await freePort()}`;
    const client = await registerWebClient("Browser BFF example", appUrl, "/bff/callback");
    const running = await start("node", ["server.js"], dir, webEnv(appUrl, client), appUrl);
    const why = () => `${running.output()}\n${app.logs.map((log) => log.message).join("\n")}`;

    // The browser: every body, cookie and redirect the app sends it is kept, to look for tokens.
    const seen: Array<string> = [];
    let jar = "";
    const browse = async (path: string, init: { method?: string; page?: boolean } = {}) => {
      const response = await fetch(new URL(path, appUrl), {
        method: init.method ?? "GET",
        headers: { cookie: jar, ...(init.page === false ? null : { "x-csrf": "1" }) },
        redirect: "manual",
      });
      const body = await response.text();
      seen.push(body, ...response.headers.getSetCookie(), locationOf(response));
      jar = withCookies(jar, response);
      return { status: response.status, body, location: locationOf(response), response };
    };

    const page = await browse("/", { page: false });
    expect(page.status).toBe(200);
    expect(page.response.headers.get("content-security-policy")).toContain("connect-src 'self'");
    expect((await browse("/app.js", { page: false })).status).toBe(200);
    expect((await browse("/bff/me")).status).toBe(401);
    // A call without the page's header (a link, a form or a script on another site) is refused.
    expect((await browse("/bff/me", { page: false })).status).toBe(403);

    const login = await browse("/bff/login", { page: false });
    expect(login.status, why()).toBe(302);
    const authorize = new URL(login.location);
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${issuer}/oauth2/authorize`);
    expect(authorize.searchParams.get("client_id")).toBe(client.clientId);
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${appUrl}/bff/callback`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("nonce")).toBeTruthy();
    expect(authorize.searchParams.get("state")).toBeTruthy();

    const authorized = await navigate(authorize);
    expect(authorized.status, `${authorized.body}\n${why()}`).toBe(302);
    const callback = new URL(authorized.location);
    expect(`${callback.origin}${callback.pathname}`).toBe(`${appUrl}/bff/callback`);
    const done = await browse(`${callback.pathname}${callback.search}`, { page: false });
    expect(done.status, why()).toBe(302);
    expect(done.location).toBe("/");
    expect(jar.split("; ").map((pair) => pair.split("=", 1)[0])).toEqual(["session"]);

    const me = await browse("/bff/me");
    expect(me.status, why()).toBe(200);
    expect(PersonSchema.parse(JSON.parse(me.body))).toEqual({
      sub: personId,
      email: PERSON.email,
      name: PERSON.name,
    });
    expect(await liveRefreshTokens(client.clientId)).toBe(1);

    // The page's call to Remy ID, made by the backend with the access token.
    const UserinfoSchema = z.object({ sub: z.string(), email: z.string(), name: z.string() });
    expect((await browse("/bff/api/userinfo", { page: false })).status).toBe(403);
    const userinfo = await browse("/bff/api/userinfo");
    expect(userinfo.status, why()).toBe(200);
    expect(UserinfoSchema.parse(JSON.parse(userinfo.body))).toMatchObject({
      sub: personId,
      email: PERSON.email,
      name: PERSON.name,
    });
    // Remy ID refuses an expired access token; the backend refreshes it once and calls again.
    await workerDb()
      .prepare("UPDATE oauthAccessToken SET expiresAt = ? WHERE clientId = ?")
      .bind(Date.now() - 60_000, client.clientId)
      .run();
    const again = await browse("/bff/api/userinfo");
    expect(again.status, why()).toBe(200);
    expect(UserinfoSchema.parse(JSON.parse(again.body)).sub).toBe(personId);
    expect(await refreshTokenRows(client.clientId)).toBe(2);
    expect(await liveRefreshTokens(client.clientId)).toBe(1);

    expect((await browse("/bff/logout", { method: "POST", page: false })).status).toBe(403);
    expect(await liveRefreshTokens(client.clientId)).toBe(1);
    const logout = await browse("/bff/logout", { method: "POST" });
    expect(logout.status, why()).toBe(200);
    const { endSessionUrl } = z
      .object({ endSessionUrl: z.string() })
      .parse(JSON.parse(logout.body));
    const endSession = new URL(endSessionUrl);
    expect(`${endSession.origin}${endSession.pathname}`).toBe(`${issuer}/oauth2/end-session`);
    expect(endSession.searchParams.get("client_id")).toBe(client.clientId);
    expect(endSession.searchParams.get("post_logout_redirect_uri")).toBe(`${appUrl}/`);
    expect(endSession.searchParams.has("id_token_hint")).toBe(false);
    expect(await liveRefreshTokens(client.clientId), why()).toBe(0);
    expect(jar).toBe("");
    expect((await browse("/bff/me")).status).toBe(401);
    // Without an ID token, Remy ID asks the person before ending its own session.
    const confirm = await navigate(endSession);
    expect(confirm.status, confirm.body).toBe(200);

    // No token in anything the browser was sent: not the ID token, not an access or refresh token
    // (the refreshed ones too).
    const hashes = await issuedTokenHashes(client.clientId);
    for (const text of seen) {
      expect(holdsToken(text, hashes), text).toBe(false);
    }
    // And the search finds each kind of token, given one: a code flow of the test's own.
    const own = await codeFlow(client, `${appUrl}/bff/callback`);
    const withOwn = await issuedTokenHashes(client.clientId);
    for (const token of [own.access_token, own.refresh_token, own.id_token]) {
      expect(holdsToken(`{"token":"${token}"}`, withOwn)).toBe(true);
    }
  });
});

/**
 * The tests that need a tool; without it, one skipped entry that says what was not run (the
 * script's verbose reporter lists it), or with REMY_ID_EXAMPLES_REQUIRE_ALL=1 (CI) one that fails.
 */
function needs(tool: boolean, why: string, tests: () => void): void {
  if (tool) {
    tests();
    return;
  }
  if (process.env.REMY_ID_EXAMPLES_REQUIRE_ALL === "1") {
    it(`not run: ${why}`, () => {
      throw new Error(
        `Not run: ${why}. REMY_ID_EXAMPLES_REQUIRE_ALL=1 asks for every example: install the tool, or unset it.`,
      );
    });
    return;
  }
  it.skip(`not run: ${why}`, () => {});
}

describe("go-oidc", () => {
  const dir = join(EXAMPLES, "go-oidc");
  const binary = join(scratch, process.platform === "win32" ? "go-oidc.exe" : "go-oidc");

  needs(onPath("go", "version"), "go-oidc (Go is not installed: go vet, go build, sign-in)", () => {
    it("passes go vet and builds", () => {
      run("go", ["vet", "./..."], dir);
      run("go", ["build", "-o", binary, "."], dir);
      expect(existsSync(binary)).toBe(true);
    });

    it("signs a person in and out", async () => {
      if (!existsSync(binary)) {
        run("go", ["build", "-o", binary, "."], dir);
      }
      const appUrl = `http://localhost:${await freePort()}`;
      const client = await registerWebClient("Go example", appUrl);
      const running = await start(binary, [], dir, webEnv(appUrl, client), appUrl);
      await signInAndOut(appUrl, client.clientId, running);
    });
  });
});

/** A Python of at least 3.11 (Authlib's floor): REMY_ID_EXAMPLES_PYTHON, else one on PATH. */
function modernPython(): string | null {
  const named = process.env.REMY_ID_EXAMPLES_PYTHON?.trim();
  const candidates = named
    ? [named]
    : ["python3.14", "python3.13", "python3.12", "python3.11", "python3"];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ["-c", "import sys; print(sys.version_info >= (3, 11))"], {
      encoding: "utf8",
    });
    if (probe.status === 0 && probe.stdout.trim() === "True") {
      return candidate;
    }
  }
  return null;
}

describe("python-authlib", () => {
  const dir = join(EXAMPLES, "python-authlib");
  const modern = modernPython();

  needs(onPath("python3"), "python-authlib's syntax check (python3 is not installed)", () => {
    it("is valid Python", () => {
      const files = readdirSync(dir).filter((name) => name.endsWith(".py"));
      expect(files.length).toBeGreaterThan(0);
      run(
        "python3",
        [
          "-c",
          "import ast, sys\nfor path in sys.argv[1:]:\n    ast.parse(open(path).read(), path)",
          ...files,
        ],
        dir,
      );
    });
  });

  needs(
    modern !== null,
    "python-authlib's sign-in (no Python 3.11 or later found; set REMY_ID_EXAMPLES_PYTHON to one)",
    () => {
      it("signs a person in and out (in a virtual environment)", async () => {
        const venv = join(scratch, "venv");
        run(modern ?? "python3", ["-m", "venv", venv], dir);
        const bin = join(venv, process.platform === "win32" ? "Scripts" : "bin");
        run(join(bin, "pip"), ["install", "--quiet", "-r", "requirements.txt"], dir);
        const appUrl = `http://localhost:${await freePort()}`;
        const client = await registerWebClient("Python example", appUrl);
        const running = await start(
          join(bin, "python"),
          ["app.py"],
          dir,
          webEnv(appUrl, client),
          appUrl,
        );
        await signInAndOut(appUrl, client.clientId, running);
      });
    },
  );
});
