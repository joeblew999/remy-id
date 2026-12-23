// http redirects for web clients (plans/native-apps.md, "Redirects for web clients"): one rule for
// registration (src/lib/admin.ts validateRedirectUri, the same from CLI, Web, MCP and REST) and
// for sign-in (src/auth.ts allowInsecureRedirectUri + src/lib/mcp-callback-gate.ts):
// - a local Remy ID (http://localhost issuer) lets web clients redirect to http loopback, so apps
//   can develop against it;
// - a production Remy ID (https) refuses them at registration with a message about the loopback
//   rules, and at sign-in, except Claude Code's two callbacks on remy-id-mcp, whose secret is still
//   required.
// The sign-in half runs remy-id's real Better Auth config (tests/auth-harness.ts).
import { call } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { router } from "../src/app/router";
import { RegisterClientInputSchema } from "../src/contract/admin";
import {
  MCP_LOOPBACK_REDIRECT_URIS,
  isLocalRemyId,
  validateRedirectUri,
  webHttpRedirectAllowed,
} from "../src/lib/admin";
import { registerClient } from "../src/lib/clients";
import { setClientStaffOnly } from "../src/lib/policy";
import {
  REMY_ID_MCP_CLIENT_ID,
  REMY_ID_MCP_REDIRECT_URIS,
  REMY_ID_ORIGINS,
} from "../src/lib/setup-spec";
import { asSignedCli } from "./_callers";
import { d1 as testD1, freshSqlite as freshTestSqlite } from "./_d1";
import { Browser, authWorld, location, pkce } from "./auth-harness";
import type { AuthWorld, Mailbox, Pkce } from "./auth-harness";

const mail = vi.hoisted((): Mailbox => ({ sent: [] }));
vi.mock("void", () => ({ waitUntil: (promise: Promise<unknown>) => promise }));
vi.mock("void/email", () => ({
  sendEmail: async (message: { to: string; text: string }) => {
    mail.sent.push(message);
    return { ok: true };
  },
}));

const ADMIN = "admin@remy-id.test";
const META = { ip: null, country: null, userAgent: null };
const PRODUCTION = REMY_ID_ORIGINS[0];
const LOCAL = "http://localhost:5174";
const SCOPE = "openid profile email";
const [CLAUDE_CODE_LOCALHOST, CLAUDE_CODE_127] = MCP_LOOPBACK_REDIRECT_URIS;
const DEV_REDIRECT = "http://localhost:5173/api/auth/callback/remy-id";

describe("the shared rule", () => {
  it("knows a local Remy ID by its http loopback origin", () => {
    expect(isLocalRemyId("http://localhost:5174/api/rpc/clients/register")).toBe(true);
    expect(isLocalRemyId("http://127.0.0.1:5174/")).toBe(true);
    expect(isLocalRemyId("http://[::1]:5174/")).toBe(true);
    expect(isLocalRemyId("https://localhost:5174/")).toBe(false);
    expect(isLocalRemyId(`${PRODUCTION}/api/rpc/clients/register`)).toBe(false);
    expect(isLocalRemyId("http://192.168.1.20:5174/")).toBe(false);
    expect(isLocalRemyId(undefined)).toBe(false);
  });

  it("names exactly Claude Code's two callbacks as the MCP loopback redirects", () => {
    expect(MCP_LOOPBACK_REDIRECT_URIS).toEqual([
      "http://localhost:33418/callback",
      "http://127.0.0.1:33418/callback",
    ]);
    expect(REMY_ID_MCP_REDIRECT_URIS).toEqual(
      expect.arrayContaining([...MCP_LOOPBACK_REDIRECT_URIS]),
    );
  });

  it("production: web clients get no http loopback, except the MCP callbacks on remy-id-mcp", () => {
    const refused = validateRedirectUri(DEV_REDIRECT, "web");
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toContain("only on a local Remy ID");
    expect(!refused.ok && refused.reason).toContain("native");
    expect(!refused.ok && refused.reason).toContain("http://127.0.0.1/<path>");
    for (const uri of MCP_LOOPBACK_REDIRECT_URIS) {
      expect(
        validateRedirectUri(uri, "web", { local: false, clientId: REMY_ID_MCP_CLIENT_ID }).ok,
      ).toBe(true);
      expect(validateRedirectUri(uri, "web", { local: false, clientId: "remy-social" }).ok).toBe(
        false,
      );
    }
    // Another port or path is not Claude Code's callback.
    expect(
      validateRedirectUri("http://localhost:33419/callback", "web", {
        local: false,
        clientId: REMY_ID_MCP_CLIENT_ID,
      }).ok,
    ).toBe(false);
    // Native loopback keeps the RFC 8252 rules (any port matches at sign-in).
    expect(validateRedirectUri("http://127.0.0.1/callback", "native").ok).toBe(true);
    expect(validateRedirectUri("https://app.example/callback", "web").ok).toBe(true);
  });

  it("local: web clients may use any http loopback redirect, never another http host", () => {
    for (const uri of [DEV_REDIRECT, "http://127.0.0.1:8787/cb", "http://[::1]:3000/cb"]) {
      expect(validateRedirectUri(uri, "web", { local: true }).ok).toBe(true);
    }
    expect(validateRedirectUri("http://192.168.1.20:5173/cb", "web", { local: true }).ok).toBe(
      false,
    );
  });

  it("the provider callback says the same (no client id: the authorize hook narrows it)", () => {
    expect(webHttpRedirectAllowed(DEV_REDIRECT, { local: true })).toBe(true);
    expect(webHttpRedirectAllowed(DEV_REDIRECT, { local: false })).toBe(false);
    expect(webHttpRedirectAllowed(CLAUDE_CODE_LOCALHOST, { local: false })).toBe(true);
    expect(webHttpRedirectAllowed(CLAUDE_CODE_127, { local: false })).toBe(true);
    expect(
      webHttpRedirectAllowed("https://claude.ai/api/mcp/auth_callback", { local: false }),
    ).toBe(false);
  });
});

function contextFor(origin: string, db: ReturnType<typeof testD1>) {
  return asSignedCli(
    { ADMIN_EMAILS: ADMIN, DB: db },
    new Request(`${origin}/api/rpc/clients/register`, { method: "POST" }),
  );
}

describe("clients.register follows the Remy ID it runs on (CLI, Web, MCP, REST)", () => {
  it("refuses an http://localhost web redirect on production, with the reason", async () => {
    const db = testD1(freshTestSqlite());
    await expect(
      call(
        router.clients.register,
        { name: "Remy Sport (dev)", clientId: "remy-sport-dev", redirectUris: [DEV_REDIRECT] },
        { context: contextFor(PRODUCTION, db) },
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining("only on a local Remy ID"),
    });
  });

  it("accepts it on a local Remy ID, and clients.update applies the same rule", async () => {
    const db = testD1(freshTestSqlite());
    const created = await call(
      router.clients.register,
      { name: "Remy Sport (dev)", clientId: "remy-sport-dev", redirectUris: [DEV_REDIRECT] },
      { context: contextFor(LOCAL, db) },
    );
    expect(created.outcome).toBe("created");
    await expect(
      call(
        router.clients.update,
        { clientId: "remy-sport-dev", redirectUris: [DEV_REDIRECT] },
        { context: contextFor(PRODUCTION, db) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("lets remy-id-mcp keep Claude Code's callbacks on production (bun run setup mcp)", async () => {
    const db = testD1(freshTestSqlite());
    const saved = await call(
      router.clients.register,
      {
        clientId: REMY_ID_MCP_CLIENT_ID,
        name: "Remy ID MCP",
        applicationType: "web",
        redirectUris: [...REMY_ID_MCP_REDIRECT_URIS],
        staffOnly: true,
        skipConsent: false,
      },
      { context: contextFor(PRODUCTION, db) },
    );
    expect(saved.outcome).toBe("created");
    expect(saved.clientSecret).toBeTruthy();
    await expect(
      call(
        router.clients.register,
        { clientId: "remy-social", name: "Remy Social", redirectUris: [CLAUDE_CODE_LOCALHOST] },
        { context: contextFor(PRODUCTION, db) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

interface WebClient {
  clientId: string;
  secret: string;
  redirectUri: string;
}

/** A browser on `w` signed in as ADMIN with the email code. */
async function signedIn(w: AuthWorld): Promise<Browser> {
  const browser = new Browser(w, mail);
  const res = await browser.signIn(ADMIN);
  expect(res.status).toBe(200);
  return browser;
}

function authorizeFor(client: WebClient, p: Pkce, redirectUri = client.redirectUri): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: redirectUri,
    scope: SCOPE,
    state: "state-1",
    code_challenge: p.challenge,
    code_challenge_method: "S256",
  });
  return `/oauth2/authorize?${query.toString()}`;
}

/** authorize → (consent, accepted) → the redirect with the code; null when refused. */
async function codeVia(
  browser: Browser,
  client: WebClient,
  p: Pkce,
  redirectUri = client.redirectUri,
): Promise<{ code: string | null; landed: URL | null; status: number }> {
  const res = await browser.send(authorizeFor(client, p, redirectUri));
  if (res.status !== 302) {
    return { code: null, landed: null, status: res.status };
  }
  let landed = location(res);
  if (landed.pathname === "/consent") {
    const accepted = await browser.postJson("/oauth2/consent", {
      accept: true,
      oauth_query: landed.search.slice(1),
    });
    const body: unknown = await accepted.json();
    const url = typeof body === "object" && body !== null && "url" in body ? String(body.url) : "";
    landed = new URL(url, browser.w.base);
  }
  return { code: landed.searchParams.get("code"), landed, status: res.status };
}

function redeemAt(
  w: AuthWorld,
  client: WebClient,
  code: string,
  p: Pkce,
  redirectUri: string,
  withSecret = true,
): Promise<Response> {
  // clients.register makes web clients client_secret_basic (what Claude Code and genericOAuth send).
  const basic = `Basic ${btoa(`${client.clientId}:${client.secret}`)}`;
  return w.auth.handler(
    new Request(`${w.base}/api/auth/oauth2/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(withSecret ? { authorization: basic } : null),
      },
      body: new URLSearchParams({
        client_id: client.clientId,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: p.verifier,
      }),
    }),
  );
}

/** Inserts a web client as an older Remy ID might have stored it (no validation). */
function storeWebClient(w: AuthWorld, clientId: string, redirectUri: string): WebClient {
  const now = Date.now();
  w.sqlite
    .prepare(
      `INSERT INTO oauthClient (
        id, clientId, clientSecret, disabled, skipConsent, enableEndSession, scopes,
        clientCredentialsScopes, createdAt, updatedAt, name, redirectUris, postLogoutRedirectUris,
        tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes, requirePKCE,
        dpopBoundAccessTokens
      ) VALUES (?, ?, NULL, 0, 1, 1, ?, '[]', ?, ?, ?, ?, '[]', 'client_secret_post', 'web',
        '["authorization_code","refresh_token"]', '["code"]', 1, 0)`,
    )
    .run(
      crypto.randomUUID(),
      clientId,
      JSON.stringify(SCOPE.split(" ")),
      now,
      now,
      clientId,
      JSON.stringify([redirectUri]),
    );
  return { clientId, secret: "", redirectUri };
}

async function productionWithMcp() {
  const w = await authWorld(ADMIN, {}, PRODUCTION);
  // What `bun run setup mcp` registers (cli/setup-remove.ts setupMcp), with production's rules.
  const saved = await registerClient(
    w.db,
    RegisterClientInputSchema.parse({
      clientId: REMY_ID_MCP_CLIENT_ID,
      name: "Remy ID MCP",
      applicationType: "web",
      redirectUris: [...REMY_ID_MCP_REDIRECT_URIS],
      scopes: SCOPE.split(" "),
      staffOnly: true,
      skipConsent: false,
    }),
    ADMIN,
    META,
  );
  const mcp: WebClient = {
    clientId: REMY_ID_MCP_CLIENT_ID,
    secret: saved.clientSecret ?? "",
    redirectUri: CLAUDE_CODE_LOCALHOST,
  };
  return { w, mcp };
}

describe("sign-in on a production Remy ID", () => {
  it("Claude Code connects: remy-id-mcp gets a code at either loopback callback, then tokens with its secret", async () => {
    const { w, mcp } = await productionWithMcp();
    const browser = await signedIn(w);
    for (const callback of [CLAUDE_CODE_LOCALHOST, CLAUDE_CODE_127]) {
      const p = pkce();
      const { code, landed } = await codeVia(browser, mcp, p, callback);
      expect(landed?.origin + (landed?.pathname ?? "")).toBe(callback);
      expect(code).toBeTruthy();
      expect(landed?.searchParams.get("iss")).toBe(`${PRODUCTION}/api/auth`);
      // The secret stays required: without it the code is refused.
      const noSecret = await redeemAt(w, mcp, code ?? "", p, callback, false);
      expect(noSecret.status).toBe(400);
      expect(await noSecret.json()).toMatchObject({ error: "invalid_client" });
      const p2 = pkce();
      const fresh = await codeVia(browser, mcp, p2, callback);
      const tokens = await redeemAt(w, mcp, fresh.code ?? "", p2, callback);
      expect(tokens.status).toBe(200);
      const body: unknown = await tokens.json();
      expect(body).toMatchObject({
        token_type: "Bearer",
        scope: expect.stringContaining("openid"),
      });
    }
  });

  it("another web client asking for Claude Code's callback gets an error, not a code", async () => {
    const { w } = await productionWithMcp();
    const stored = storeWebClient(w, "remy-social", CLAUDE_CODE_LOCALHOST);
    const browser = await signedIn(w);
    const res = await browser.send(authorizeFor(stored, pkce()));
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error: "invalid_request" });
  });

  it("a web client stored with an http://localhost redirect still can't sign anyone in", async () => {
    const { w } = await productionWithMcp();
    const stored = storeWebClient(w, "remy-sport-dev", DEV_REDIRECT);
    const browser = await signedIn(w);
    const res = await browser.send(authorizeFor(stored, pkce()));
    // The provider's own error page: never a redirect to the http URI.
    expect(res.status).toBe(302);
    const landed = location(res);
    expect(landed.origin + landed.pathname).not.toBe(DEV_REDIRECT);
    expect(landed.searchParams.get("error")).toBe("invalid_request");
    expect(landed.searchParams.get("code")).toBeNull();
  });
});

describe("sign-in on a local Remy ID", () => {
  it("a web client registered with an http://localhost redirect signs someone in end to end", async () => {
    const w = await authWorld(ADMIN, {}, LOCAL);
    const saved = await registerClient(
      w.db,
      RegisterClientInputSchema.parse({
        clientId: "remy-sport-dev",
        name: "Remy Sport (dev)",
        redirectUris: [DEV_REDIRECT],
        scopes: SCOPE.split(" "),
      }),
      ADMIN,
      META,
      { local: true },
    );
    await setClientStaffOnly(w.db, "remy-sport-dev", false);
    const client: WebClient = {
      clientId: "remy-sport-dev",
      secret: saved.clientSecret ?? "",
      redirectUri: DEV_REDIRECT,
    };
    const browser = await signedIn(w);
    const p = pkce();
    const { code, landed } = await codeVia(browser, client, p);
    expect(landed?.origin + (landed?.pathname ?? "")).toBe(DEV_REDIRECT);
    expect(code).toBeTruthy();
    const tokens = await redeemAt(w, client, code ?? "", p, DEV_REDIRECT);
    expect(tokens.status).toBe(200);
    // Web clients match exactly: another port is not the registered redirect.
    const otherPort = await browser.send(
      authorizeFor(client, pkce(), "http://localhost:5175/api/auth/callback/remy-id"),
    );
    expect(location(otherPort).searchParams.get("code")).toBeNull();
  });
});
