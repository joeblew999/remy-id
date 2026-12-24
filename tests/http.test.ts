// The built Worker over HTTP (Void's guide/testing.md "Test a built app"): what only shows once
// Void's config, the middleware, the pages and Better Auth run together, as they do on Cloudflare.
// `bun run test` builds first (`vp build`); after changing src/, build again before `vp test run`.
//
// - void.config.ts: the security headers (`routing.headers`), the report-only CSP (`csp`) and
//   `alwaysUseHttps`.
// - src/middleware/02.page-gate.ts: /account needs a session, /admin/* needs staff.
// - src/middleware/00.database.ts: /api/rpc carries the D1 bookmark in X-DB-Bookmark.
// - Middleware `paths`: a hashed asset never meets the app's middleware.
// - src/middleware/00.auth-rate-limit.ts: sign-in codes limited per address by Cloudflare's rate
//   limiters (`cloudflare.ratelimits`), nothing counted in D1.
// - Cookies set during an /api/rpc call reach the browser once (Void forwards cookies that
//   `auth.api.*` calls set; /api/rpc also copies the OAuth state cookie by hand).
//
// Requests go to https://remy-id.test, not to `app.url`: the test server hands any absolute URL to
// the Worker as it is, so the Worker sees a deployed Remy ID (https, a real host: Better Auth's
// `__Secure-` cookies, Void's Cloudflare rate-limit defaults keyed by CF-Connecting-IP, none of a
// local Remy ID's dev-only plugins). `app.url` is a loopback http URL, which Remy ID treats as a
// local dev server (src/lib/admin.ts isLocalRemyId); the last test covers that origin. Requests that
// may redirect use `redirect: "manual"`: following one would leave the test server for the network.
//
// A signed-in person is a user and session row in the Worker's D1 plus Better Auth's signed session
// cookie, computed with the test secret: createTestApp() captures no email and sign-in codes are
// stored hashed, so signing in through /sign-in is not possible here.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp } from "void/testing";
import { z } from "zod";
import type { TestApp } from "void/testing";
import { DB_BOOKMARK_HEADER, memoryBookmarks } from "../src/lib/db-bookmark";
import {
  DEPLOY_TARGETS,
  WORKER_INSTANCE_VAR,
  WORKER_TARGET_VAR,
  deployTarget,
} from "../src/lib/deploy-targets";
import { createRpcClient } from "../src/lib/rpc-client";
import { toBase64 } from "./_bytes";
import { ACME_PRODUCTION, ACME_STAGING } from "./_instance";

const ROOT = join(import.meta.dirname, "..");

/** Where the Worker thinks it runs (see above). `.test` never resolves, so nothing leaves. */
const ORIGIN = "https://remy-id.test";
/** BETTER_AUTH_SECRET for this Worker: long enough for Better Auth, never a real one. */
const SECRET = "remy-id-http-test-secret-0123456789abcdefghijklmn";
const STAFF = "staff@remy-id.test";
/** Better Auth's session cookie on an https origin. */
const SESSION_COOKIE = "__Secure-better-auth.session_token";
/** Better Auth's default session length (7 days); src/auth.ts keeps it, and the 1-day refresh. */
const DAY = 24 * 60 * 60 * 1000;
const SESSION_LENGTH = 7 * DAY;

let app: TestApp;

beforeAll(async () => {
  app = await createTestApp({
    vars: {
      BETTER_AUTH_SECRET: SECRET,
      ADMIN_EMAILS: STAFF,
      // Google on (with values Google never sees), so account.methods.connect has a provider to
      // start; it only builds the authorize URL.
      GOOGLE_CLIENT_ID: "remy-id-http-test.apps.googleusercontent.test",
      GOOGLE_CLIENT_SECRET: "remy-id-http-test-google-secret",
    },
  });
});

afterAll(async () => {
  await app?.dispose();
});

/** `path` on the deployed-looking origin. */
function at(path: string): string {
  return `${ORIGIN}${path}`;
}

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

/** The Worker's D1 binding. */
function workerDb(): D1Database {
  const db: unknown = app.env.DB;
  if (!isD1(db)) {
    throw new Error("the built Worker has no D1 binding named DB");
  }
  return db;
}

/** The Worker's error logs, for a failed assertion's message. */
function errorLogs(): string {
  return app.logs
    .filter((log) => log.level === "error")
    .map((log) => log.message)
    .join("\n");
}

/**
 * Better Auth's signed cookie value (better-call's signCookieValue, node_modules/better-call/dist/
 * crypto.mjs): `<value>.<base64 HMAC-SHA256(secret, value)>`, URL-encoded.
 */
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

/**
 * A person signed in on this Remy ID: a user (made once per email) and a new session row in the
 * Worker's D1, and the `cookie` header their browser sends. `expiresAt` defaults to a fresh session,
 * which Better Auth leaves alone; one that expires within 6 days is due for its daily refresh.
 */
async function signedIn(email: string, expiresAt = Date.now() + SESSION_LENGTH): Promise<string> {
  const db = workerDb();
  const userId = `user-${crypto.randomUUID()}`;
  const token = crypto.randomUUID().replaceAll("-", "");
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT (email) DO NOTHING",
      )
      .bind(userId, email.split("@")[0] ?? email, email, now, now),
    db
      .prepare(
        "INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES (?, ?, (SELECT id FROM user WHERE email = ?), ?, ?, ?)",
      )
      .bind(`session-${crypto.randomUUID()}`, token, email, expiresAt, now, now),
  ]);
  return `${SESSION_COOKIE}=${await signedCookieValue(token)}`;
}

/** The name of each cookie a response sets, one entry per Set-Cookie header. */
function setCookieNames(response: Response): Array<string> {
  return response.headers.getSetCookie().map((cookie) => cookie.split("=", 1)[0] ?? "");
}

interface Exchange {
  sent: Headers;
  response: Response;
}

/**
 * The typed oRPC client the pages and the CLI use (src/lib/rpc-client.ts, which keeps the newest
 * D1 bookmark), sending through the built Worker; `exchanges` records each request and response.
 */
function rpcClient(headers: Record<string, string> = {}) {
  const exchanges: Array<Exchange> = [];
  const client = createRpcClient(ORIGIN, {
    headers: { origin: ORIGIN, ...headers },
    bookmarks: memoryBookmarks(),
    fetch: async (url, init) => {
      const response = await app.fetch(url, { ...init, redirect: "manual" });
      exchanges.push({ sent: new Headers(init.headers), response: response.clone() });
      return response;
    },
  });
  return { client, exchanges };
}

/** The one exchange a single call made. */
function only(exchanges: ReadonlyArray<Exchange>): Exchange {
  expect(exchanges).toHaveLength(1);
  const [exchange] = exchanges;
  if (!exchange) {
    throw new Error("no exchange");
  }
  return exchange;
}

/** The headers src/middleware/03.security-headers.ts gives every Worker response. */
function securityHeaders(response: Response) {
  return {
    referrer: response.headers.get("referrer-policy"),
    nosniff: response.headers.get("x-content-type-options"),
    hsts: response.headers.get("strict-transport-security"),
    permissions: response.headers.get("permissions-policy"),
    frame: response.headers.get("x-frame-options"),
  };
}

/** What the middleware sets. */
const CONFIGURED_HEADERS = {
  referrer: "same-origin",
  nosniff: "nosniff",
  hsts: "max-age=31536000",
  permissions: "camera=(), microphone=(), geolocation=()",
  frame: "DENY",
};

/** The page's module script: its built asset and the nonce it carries. */
function moduleScript(html: string): { src: string; nonce: string } | null {
  const match = /<script type="module" src="(\/assets\/[^"]+\.js)" nonce="([^"]+)"/.exec(html);
  return match?.[1] && match[2] ? { src: match[1], nonce: match[2] } : null;
}

describe("security headers, CSP, HTTPS", () => {
  it("a page carries the security headers, and sign-in is never stored", async () => {
    const page = await app.fetch(at("/sign-in"), { redirect: "manual" });
    expect(page.status, errorLogs()).toBe(200);
    expect(securityHeaders(page)).toEqual(CONFIGURED_HEADERS);
    expect(page.headers.get("cache-control")).toBe("no-store");
  });

  it("hashed assets skip the Worker: no header rule or public/_headers turns Void's bypass off", () => {
    const config: unknown = JSON.parse(
      readFileSync(join(ROOT, ".cloudflare/output/v1/workers/default/worker.config.json"), "utf8"),
    );
    const rules =
      typeof config === "object" && config !== null && "assets" in config
        ? JSON.stringify(config.assets)
        : "";
    expect(rules).toMatch(/"!\/assets\/[^"]+\.js"/);
    expect(existsSync(join(ROOT, "public/_headers"))).toBe(false);
  });

  it("an API response carries the security headers", async () => {
    const { client, exchanges } = rpcClient();
    await client.public.config({});
    expect(securityHeaders(only(exchanges).response)).toEqual(CONFIGURED_HEADERS);
  });

  it("a page carries the report-only CSP: its scripts' nonce, no framing, Turnstile's frame", async () => {
    const page = await app.fetch(at("/sign-in"), { redirect: "manual" });
    expect(page.headers.get("content-security-policy")).toBeNull();
    const policy = page.headers.get("content-security-policy-report-only") ?? "";
    const directives = new Map(
      policy
        .split(";")
        .map((part) => part.trim().split(/\s+/))
        .map(([name = "", ...sources]) => [name, sources]),
    );
    expect(directives.get("frame-ancestors"), policy).toEqual(["'none'"]);
    expect(directives.get("frame-src"), policy).toEqual(["https://challenges.cloudflare.com"]);
    const nonce = directives
      .get("script-src")
      ?.find((source) => source.startsWith("'nonce-"))
      ?.slice("'nonce-".length, -1);
    expect(nonce, policy).toBeTruthy();
    expect(moduleScript(await page.text())?.nonce).toBe(nonce);
  });

  it("plain http goes to https with the path and query (alwaysUseHttps)", async () => {
    const response = await app.fetch("http://remy-id.test/sign-in?client_id=app", {
      redirect: "manual",
    });
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("https://remy-id.test/sign-in?client_id=app");
  });
});

describe("the page gate (src/middleware/02.page-gate.ts)", () => {
  it("signed out, /account and /admin/clients go to /sign-in", async () => {
    for (const path of ["/account", "/admin/clients"]) {
      const response = await app.fetch(at(path), { redirect: "manual" });
      expect(response.status, path).toBe(302);
      expect(response.headers.get("location"), path).toBe("/sign-in");
    }
  });

  it("signed in without staff, /admin/clients answers 403 and /account renders", async () => {
    const cookie = await signedIn("person@remy-id.test");
    const admin = await app.fetch(at("/admin/clients"), {
      headers: { cookie },
      redirect: "manual",
    });
    expect(admin.status, errorLogs()).toBe(403);
    expect(await admin.text()).toContain("staff");
    const account = await app.fetch(at("/account"), { headers: { cookie }, redirect: "manual" });
    expect(account.status, errorLogs()).toBe(200);
    expect(account.headers.get("content-type")).toContain("text/html");
  });

  it("signed in as staff (ADMIN_EMAILS), /admin/clients renders", async () => {
    const cookie = await signedIn(STAFF);
    const admin = await app.fetch(at("/admin/clients"), {
      headers: { cookie },
      redirect: "manual",
    });
    expect(admin.status, errorLogs()).toBe(200);
    expect(admin.headers.get("content-type")).toContain("text/html");
  });
});

describe("pages arrive filled in (loaders call the router in-process, src/app/page-rpc.ts)", () => {
  it("/admin/users has a seeded user in its first HTML, with the join time as a UTC stamp", async () => {
    const cookie = await signedIn(STAFF);
    await signedIn("seeded-person@remy-id.test");
    // A fixed join time, so the stamp the server renders (src/lib/page-time.ts) is known.
    await workerDb()
      .prepare("UPDATE user SET createdAt = ? WHERE email = ?")
      .bind(Date.UTC(2026, 0, 2, 3, 4), "seeded-person@remy-id.test")
      .run();
    const page = await app.fetch(at("/admin/users"), { headers: { cookie }, redirect: "manual" });
    expect(page.status, errorLogs()).toBe(200);
    const html = await page.text();
    expect(html).toContain("seeded-person@remy-id.test");
    expect(html).toContain("Joined 2026-01-02 03:04 UTC");
  });

  it("/admin/users?q= runs the search in the loader", async () => {
    const cookie = await signedIn(STAFF);
    await signedIn("findme-one@remy-id.test");
    await signedIn("hidden-two@remy-id.test");
    const page = await app.fetch(at("/admin/users?q=findme"), {
      headers: { cookie },
      redirect: "manual",
    });
    expect(page.status, errorLogs()).toBe(200);
    const html = await page.text();
    expect(html).toContain("findme-one@remy-id.test");
    expect(html).not.toContain("hidden-two@remy-id.test");
  });

  it("/account has the person's name and the header links in its first HTML", async () => {
    const cookie = await signedIn("named-person@remy-id.test");
    await workerDb()
      .prepare("UPDATE user SET name = ? WHERE email = ?")
      .bind("Ada Filled-In", "named-person@remy-id.test")
      .run();
    const page = await app.fetch(at("/account"), { headers: { cookie }, redirect: "manual" });
    expect(page.status, errorLogs()).toBe(200);
    const html = await page.text();
    expect(html).toContain("Ada Filled-In");
    expect(html).toContain("named-person@remy-id.test");
    // The layout's header link from the loader's shared data, not a browser fetch.
    expect(html).toMatch(/<a [^>]*href="\/account"/);
  });

  it("/sign-in has its ways in (public.config) in its first HTML", async () => {
    // The app's registered name for a signed request: tests/public-screens.test.ts.
    const page = await app.fetch(at("/sign-in?client_id=remy-sport"), { redirect: "manual" });
    expect(page.status, errorLogs()).toBe(200);
    const html = await page.text();
    // Google is configured for this Worker (vars above).
    expect(html).toContain("Continue with Google");
  });

  it("/consent has the app, its scopes and who is signed in, in its first HTML", async () => {
    const cookie = await signedIn("consenting@remy-id.test");
    const page = await app.fetch(at("/consent?client_id=remy-unknown-app&scope=openid%20email"), {
      headers: { cookie },
      redirect: "manual",
    });
    expect(page.status, errorLogs()).toBe(200);
    const html = await page.text();
    // No app is registered as remy-unknown-app, so the page names none (tests/public-screens.test.ts).
    expect(html).toContain("Allow this Remy app to use your Remy ID account?");
    expect(html).toContain("consenting@remy-id.test");
  });
});

describe("the D1 bookmark (src/middleware/00.database.ts)", () => {
  it("/api/rpc answers with a bookmark, uncached, and starts from the one sent back", async () => {
    // A read on the request's D1 session (the launcher reads the app registry through Void's db).
    // public.config comes from KV, and account.me, sessions, grants and methods read the primary
    // on their own session (src/lib/primary-db.ts): none of them moves the bookmark.
    const cookie = await signedIn("bookmark-read@remy-id.test");
    const { client, exchanges } = rpcClient({ cookie });
    await client.account.apps({});
    const [first] = exchanges;
    expect(first?.sent.get(DB_BOOKMARK_HEADER) ?? null).toBeNull();
    const bookmark = first?.response.headers.get(DB_BOOKMARK_HEADER) ?? "";
    expect(bookmark, errorLogs()).not.toBe("");
    expect(first?.response.headers.get("cache-control")).toBe("private, no-store");

    // The client sends back the bookmark it kept; the Worker starts the D1 session from it.
    await client.account.apps({});
    const second = exchanges[1];
    expect(second?.sent.get(DB_BOOKMARK_HEADER)).toBe(bookmark);
    expect(second?.response.status, errorLogs()).toBe(200);
    const next = second?.response.headers.get(DB_BOOKMARK_HEADER) ?? "";
    expect(next >= bookmark, `${next} after ${bookmark}`).toBe(true);
  });

  it("a signed-in call stays private and uncached with its bookmark", async () => {
    const cookie = await signedIn("bookmark@remy-id.test");
    const { client, exchanges } = rpcClient({ cookie });
    await client.account.profile.update({ name: "Bookmark" });
    await client.account.me({});
    const [write, read] = exchanges;
    const bookmark = write?.response.headers.get(DB_BOOKMARK_HEADER) ?? "";
    expect(bookmark, errorLogs()).not.toBe("");
    expect(write?.response.headers.get("cache-control")).toBe("private, no-store");
    expect(read?.sent.get(DB_BOOKMARK_HEADER)).toBe(bookmark);
    expect(read?.response.status, errorLogs()).toBe(200);
    expect(read?.response.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("middleware paths", () => {
  it("a page runs the locale middleware: <html lang dir> from Accept-Language", async () => {
    const page = await app.fetch(at("/sign-in"), {
      headers: { "accept-language": "ar" },
      redirect: "manual",
    });
    expect(await page.text()).toMatch(/<html[^>]* lang="ar"[^>]* dir="rtl"/);
  });

  it("a hashed asset from the build never meets the app's middleware", async () => {
    // The sign-in page's own script, as a browser loads it.
    const html = await (await app.fetch(at("/sign-in"), { redirect: "manual" })).text();
    const asset = moduleScript(html)?.src ?? "";
    // Fingerprinted: `<name>-<hash>.js`.
    expect(asset, html.slice(0, 2000)).toMatch(/^\/assets\/[\w-]+-[\w-]{8}\.js$/);
    const response = await app.fetch(at(asset), {
      headers: { "accept-language": "ar" },
      redirect: "manual",
    });
    expect(response.status, errorLogs()).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    // The page gate checks no path itself, so only its `paths` keep it off: had it run, this
    // signed-out request would have gone to /sign-in.
    expect(response.headers.get("location")).toBeNull();
    // Nor the database middleware's response headers.
    expect(response.headers.get(DB_BOOKMARK_HEADER)).toBeNull();
    expect(response.headers.get("cache-control")).toContain("immutable");
  });
});

/** Asks for a sign-in code as /sign-in does, from `ip` (Cloudflare's CF-Connecting-IP). */
function sendCode(ip: string, email = "limited@remy-id.test"): Promise<Response> {
  return app.fetch(at("/api/auth/email-otp/send-verification-otp"), {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": ip },
    body: JSON.stringify({ email, type: "sign-in" }),
    redirect: "manual",
  });
}

describe("rate limits (src/middleware/00.auth-rate-limit.ts, Cloudflare's limiters)", () => {
  it("the fourth sign-in code to one address within a minute gets 429, whatever IP asks, and D1 counts nothing", async () => {
    // The local limiter starts a new count when the clock minute changes: if it changed during the
    // sends, try again with a fresh address.
    for (let attempt = 0; attempt < 3; attempt++) {
      const minute = Math.floor(Date.now() / 60_000);
      const email = `limited-${attempt}-${minute}@remy-id.test`;
      const responses: Array<Response> = [];
      for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3", "198.51.100.4"]) {
        responses.push(await sendCode(ip, email));
      }
      if (Math.floor(Date.now() / 60_000) !== minute) {
        continue;
      }
      // src/lib/auth-rate-limits.ts AUTH_LIMITERS.codeSendEmail: 3 a minute per address.
      expect(
        responses.map((r) => r.status),
        errorLogs(),
      ).toEqual([200, 200, 200, 429]);
      const refused = responses[3];
      expect(refused?.headers.get("Retry-After")).toBe("60");
      expect(await refused?.json()).toEqual({
        message: "Too many requests. Please try again later.",
      });
      // Another address from the same IP has its own count.
      expect((await sendCode("198.51.100.4", `other-${minute}@remy-id.test`)).status).toBe(200);
      // Better Auth's limiter is off and its D1 table is gone: nothing counts in the database.
      const table = await workerDb()
        .prepare(
          "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'rateLimit'",
        )
        .first<{ n: number }>();
      expect(table?.n).toBe(0);
      return;
    }
    throw new Error("the clock minute changed during every attempt");
  });
});

describe("cookies set during /api/rpc", () => {
  it("a session Better Auth refreshes gets one session cookie", async () => {
    // Expires in 3 days: due for Better Auth's daily refresh, so the session lookup sets the cookie.
    const cookie = await signedIn("refresh@remy-id.test", Date.now() + 3 * DAY);
    const { client, exchanges } = rpcClient({ cookie });
    await client.account.me({});
    const { response } = only(exchanges);
    const sessionCookies = response.headers
      .getSetCookie()
      .filter((value) => value.startsWith(`${SESSION_COOKIE}=`));
    expect(sessionCookies, errorLogs()).toHaveLength(1);
    // Better Auth signed the same token the way this file does.
    expect(sessionCookies[0]?.startsWith(`${cookie};`)).toBe(true);
  });

  it("account.methods.connect sets the OAuth state cookie once", async () => {
    const cookie = await signedIn("connect@remy-id.test");
    const { client, exchanges } = rpcClient({ cookie });
    const { url } = await client.account.methods.connect({ provider: "google" });
    expect(new URL(url).hostname).toBe("accounts.google.com");
    const names = setCookieNames(only(exchanges).response);
    expect(names, errorLogs()).toEqual(["__Secure-better-auth.state"]);
  });
});

describe("the REST face (src/lib/rest-face-spec.ts; plans/scopes.md step 12)", () => {
  it("a removed legacy path answers 404, and POST /api/clients is still served", async () => {
    const me = await app.fetch(at("/api/me"), { redirect: "manual" });
    expect(me.status, errorLogs()).toBe(404);
    // The one path other apps' setup scripts call: without a credential, "sign in" comes first.
    const register = await app.fetch(at("/api/clients"), {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ clientId: "http-test-app", name: "HTTP Test" }),
      redirect: "manual",
    });
    expect(register.status, errorLogs()).toBe(401);
    expect(await register.json()).toEqual({ error: "Sign in required" });
  });
});

describe("a local Remy ID (app.url: loopback http, as `vp dev` serves it)", () => {
  // The dev-social plugin's init (src/lib/dev-social.ts) reads the dev providers during Void's auth
  // pass, before src/middleware/00.database.ts picks the request's D1 session. On the shared `db`
  // that read opened the session first and setSession("first-primary") threw ("cannot strengthen an
  // opened session"): every /api/auth/* request answered 500 locally. It reads with its own session.
  it("sending a sign-in code works on a local Remy ID (dev-social reads with its own D1 session, before 00.database.ts)", async () => {
    const response = await app.fetch("/api/auth/email-otp/send-verification-otp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: app.url.origin,
        "cf-connecting-ip": "198.51.100.30",
      },
      body: JSON.stringify({ email: "local@remy-id.test", type: "sign-in" }),
      redirect: "manual",
    });
    expect(response.status, errorLogs()).toBe(200);
  });
});

describe("each target's MCP metadata names its own address (requestSite, src/lib/worker-site.ts)", () => {
  // Staging's /.well-known/oauth-protected-resource once named production's /api/mcp.
  for (const target of Object.values(DEPLOY_TARGETS)) {
    it(`${target.name}: the protected resource metadata and the /api/mcp challenge`, async () => {
      const origin = `https://${target.host}`;
      const metadata = await app.fetch(`${origin}/.well-known/oauth-protected-resource`, {
        redirect: "manual",
      });
      expect(metadata.status, errorLogs()).toBe(200);
      expect(await metadata.json()).toMatchObject({
        resource: `${origin}/api/mcp`,
        authorization_servers: [`${origin}/api/auth`],
      });
      const mcp = await app.fetch(`${origin}/api/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        redirect: "manual",
      });
      expect(mcp.status, errorLogs()).toBe(401);
      expect(mcp.headers.get("www-authenticate")).toContain(
        `resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      );
    });
  }
});

const ProtectedResourceSchema = z.object({ resource: z.string() });

/** The MCP resource a Worker names for a request to `origin`. */
async function mcpResource(worker: TestApp, origin: string): Promise<string> {
  const metadata = await worker.fetch(`${origin}/.well-known/oauth-protected-resource`, {
    redirect: "manual",
  });
  expect(metadata.status).toBe(200);
  return ProtectedResourceSchema.parse(await metadata.json()).resource;
}

describe("a host the instance doesn't name: the target the Worker was deployed as (WORKER_TARGET_VAR)", () => {
  const resource = mcpResource;

  it("this build's target (void.config.ts sets the var from REMY_ID_TARGET)", async () => {
    const built = deployTarget(process.env.REMY_ID_TARGET);
    expect(await resource(app, ORIGIN)).toBe(`https://${built.host}/api/mcp`);
  });

  // A Worker deployed as another target answers as that one on a host it doesn't recognise (a
  // local dev server of staging), and still by host on the instance's own addresses.
  const other = Object.values(DEPLOY_TARGETS).find((target) => !target.isDefault);
  it.runIf(other)("another target's Worker answers as that target", async () => {
    if (!other) {
      return;
    }
    const worker = await createTestApp({
      vars: { BETTER_AUTH_SECRET: SECRET, [WORKER_TARGET_VAR]: other.name },
    });
    try {
      expect(await resource(worker, ORIGIN)).toBe(`https://${other.host}/api/mcp`);
      for (const target of Object.values(DEPLOY_TARGETS)) {
        expect(await resource(worker, `https://${target.host}`)).toBe(
          `https://${target.host}/api/mcp`,
        );
      }
    } finally {
      await worker.dispose();
    }
  });
});

describe("a Worker from a release bundle: its operator's instance from WORKER_INSTANCE_VAR", () => {
  // `remy-id self-host` deploys a build whose compiled-in instance is a placeholder, and hands the
  // Worker its operator's instance as a var (cli/bundle.ts). Every fact a request reads comes from
  // that instance: here another operator's (tests/_instance.ts ACME), deployed as its staging.
  const acme = {
    service: "acme-id",
    domain: "id.example.com",
    zone: "example.com",
    environments: [
      { name: "production", protected: true },
      { name: "staging", protected: false },
    ],
  };

  it("answers as the operator's target, by host and by its WORKER_TARGET_VAR", async () => {
    const worker = await createTestApp({
      vars: {
        BETTER_AUTH_SECRET: SECRET,
        [WORKER_TARGET_VAR]: ACME_STAGING.name,
        [WORKER_INSTANCE_VAR]: JSON.stringify(acme),
      },
    });
    try {
      expect(await mcpResource(worker, ORIGIN)).toBe(`https://${ACME_STAGING.host}/api/mcp`);
      expect(await mcpResource(worker, `https://${ACME_PRODUCTION.host}`)).toBe(
        `https://${ACME_PRODUCTION.host}/api/mcp`,
      );
      // Never the compiled-in instance's addresses.
      const own = deployTarget(process.env.REMY_ID_TARGET);
      expect(await mcpResource(worker, `https://${own.host}`)).toBe(
        `https://${ACME_STAGING.host}/api/mcp`,
      );
    } finally {
      await worker.dispose();
    }
  });
});
