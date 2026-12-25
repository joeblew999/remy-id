// A person's command-line sign-in (plans/product.md stage 8), end to end on Void's local D1 with
// remy-id's REAL Better Auth config (tests/auth-harness.ts): setup item `cli` registers the target's
// command-line client through setup.restore (as `bun run setup cli`, the Web and MCP do), then the
// CLI's own loopback login (cli/sign-in.ts: a real listener on 127.0.0.1, PKCE, state) runs against
// it with a browser that signs in by email code and confirms. The token then reaches the contract
// as /api/rpc takes it (src/app/callers.ts rpcCaller): the person, with their own staff scopes.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call } from "@orpc/server";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { rpcCaller } from "../src/app/callers";
import type { BearerVerifier } from "../src/app/callers";
import { router } from "../src/app/router";
import { ADMIN_SCOPES } from "../src/lib/scopes";
import { cliBearerDecision } from "../src/lib/bearer";
import type { BearerFacts } from "../src/lib/bearer";
import { deriveTarget } from "../src/lib/deploy-targets";
import {
  REMY_ID_CLI_REDIRECT_URI,
  REMY_ID_CLI_SCOPES,
  REMY_ID_MCP_CLIENT_ID,
  cliClientId,
  remyIdSite,
} from "../src/lib/setup-spec";
import { authorizeUrl, loginWithBrowser, revokeToken } from "../cli/sign-in";
import {
  REFRESH_MARGIN_MS,
  forgetSignIn,
  freshAccessToken,
  readSignIn,
  readSignIns,
  saveSignIn,
  signInFile,
} from "../cli/sign-in-store";
import type { SignInFetch } from "../cli/sign-in-store";
import { Browser, Mailbox, authWorld } from "./auth-harness";
import type { AuthWorld } from "./auth-harness";
import { asSession } from "./_callers";
import { row, rows, setupTestEnv } from "./_env";

const BASE = "http://localhost:5197";
const ADMIN = "admin@remy-id.test";
const USER = "someone@remy-id.test";
const SITE = remyIdSite(deriveTarget("production"));
const CLIENT_ID = cliClientId(SITE.target);

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
const home = mkdtempSync(join(tmpdir(), "remy-id-sign-in-"));
afterAll(() => {
  mail.dispose();
  rmSync(home, { recursive: true, force: true });
});

/** Sends the CLI's requests to the local Remy ID instead of the network. */
function localFetch(w: AuthWorld): SignInFetch {
  return (url, init) => w.handle(new Request(url, init));
}

function isFacts(value: unknown): value is BearerFacts {
  return (
    typeof value === "object" &&
    value !== null &&
    "clientId" in value &&
    "email" in value &&
    "scopes" in value &&
    "audiences" in value
  );
}

/** src/lib/bearer-plugin.ts's endpoint, as auth.api carries it (the harness's options are untyped). */
type VerifyEndpoint = (ctx: { body: { token: string } }) => Promise<{ facts?: BearerFacts | null }>;

function isVerifyEndpoint(value: unknown): value is VerifyEndpoint {
  return typeof value === "function";
}

/** The server-only token check /api/rpc hands rpcCaller (src/routes/api/rpc/[...path].ts). */
function verifier(w: AuthWorld): BearerVerifier {
  return async (token) => {
    const api: unknown = w.auth.api;
    const verify: unknown =
      typeof api === "object" && api !== null && "remyVerifyBearer" in api
        ? api.remyVerifyBearer
        : null;
    if (!isVerifyEndpoint(verify)) {
      throw new Error("src/auth.ts has no remyVerifyBearer endpoint");
    }
    const { facts } = await w.run(() => verify({ body: { token } }));
    return isFacts(facts) ? facts : null;
  };
}

/** setup.restore / setup.remove for `cli`, as staff on this local Remy ID. */
function staffContext(w: AuthWorld) {
  return asSession(ADMIN, w.env, {
    request: new Request(`${BASE}/api/rpc/setup/restore`, { headers: { origin: BASE } }),
  });
}

/**
 * The browser the CLI opens: signs in by email code where Remy ID asks, confirms the consent
 * screen, and follows the final redirect to the CLI's loopback listener (a real HTTP request).
 */
async function browse(w: AuthWorld, email: string, url: string): Promise<void> {
  const browser = new Browser(w, mail);
  const path = (u: string) => u.slice(`${BASE}/api/auth`.length);
  let res = await browser.send(path(url));
  let next = new URL(res.headers.get("location") ?? "", BASE);
  if (next.pathname === "/sign-in") {
    mail.clear();
    await browser.postJson("/email-otp/send-verification-otp", { email, type: "sign-in" });
    const otp = /\d{6}/.exec(mail.sent.find((m) => m.to === email)?.text ?? "")?.[0] ?? "";
    res = await browser.postJson("/sign-in/email-otp", {
      email,
      otp,
      oauth_query: next.search.slice(1),
    });
    if (res.status === 403) {
      // The sign-in page shows the refusal (a staff-only client) and goes nowhere. The person signs
      // in on its own and tries again: Remy ID then sends the browser back with access_denied.
      await browser.signIn(email);
      res = await browser.send(path(url));
      await fetch(new URL(res.headers.get("location") ?? "", BASE));
      return;
    }
    next = new URL(z.object({ url: z.string() }).parse(await res.json()).url, BASE);
  }
  if (next.pathname === "/consent") {
    res = await browser.postJson("/oauth2/consent", {
      accept: true,
      oauth_query: next.search.slice(1),
    });
    next = new URL(z.object({ url: z.string() }).parse(await res.json()).url, BASE);
  }
  // http://127.0.0.1:<port>/callback?code=…&state=… (or ?error=…): the CLI's listener answers it.
  expect(next.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  await fetch(next);
}

async function world() {
  const w = await authWorld(fx, ADMIN, {}, BASE);
  const restored = await call(router.setup.restore, { id: "cli" }, { context: staffContext(w) });
  return { w, restored };
}

async function login(w: AuthWorld, email: string) {
  return loginWithBrowser({
    origin: BASE,
    clientId: CLIENT_ID,
    fetch: localFetch(w),
    timeoutMs: 20_000,
    open: (url) => browse(w, email, url),
  });
}

/** What /api/rpc makes of a request carrying `token`. */
async function callerFor(w: AuthWorld, token: string) {
  return rpcCaller(
    new Request(`${BASE}/api/rpc/account/me`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    }),
    w.env,
    verifier(w),
  );
}

describe("setup item cli", () => {
  it("registers the command-line client through setup.restore, once, and setup.status follows", async () => {
    const { w, restored } = await world();
    expect(restored).toMatchObject({ id: "cli", outcome: "restored", command: null });
    expect(restored.message).toContain("bun run admin login");
    const again = await call(router.setup.restore, { id: "cli" }, { context: staffContext(w) });
    expect(again.outcome).toBe("already");
    expect(
      await row(
        fx.db,
        "SELECT applicationType, tokenEndpointAuthMethod, redirectUris, scopes FROM oauthClient WHERE clientId = ?",
        CLIENT_ID,
      ),
    ).toEqual({
      applicationType: "native",
      tokenEndpointAuthMethod: "none",
      redirectUris: JSON.stringify([REMY_ID_CLI_REDIRECT_URI]),
      scopes: JSON.stringify(REMY_ID_CLI_SCOPES),
    });
    const status = await call(router.setup.status, {}, { context: staffContext(w) });
    expect(status.readiness.find((r) => r.id === "cli")).toMatchObject({
      status: "ok",
      removeVia: "server",
      restoreVia: "server",
    });

    const removed = await call(router.setup.remove, { id: "cli" }, { context: staffContext(w) });
    expect(removed.outcome).toBe("removed");
    expect(
      (await call(router.setup.remove, { id: "cli" }, { context: staffContext(w) })).outcome,
    ).toBe("absent");
    const after = await call(router.setup.status, {}, { context: staffContext(w) });
    expect(after.readiness.find((r) => r.id === "cli")).toMatchObject({
      status: "missing",
      command: "bun run setup cli",
    });
    const actions = (
      await rows<{ action: string }>(fx.db, "SELECT action FROM audit_log ORDER BY rowid")
    ).map((r) => r.action);
    expect(actions).toEqual([
      "setup.cli_registered",
      "setup.cli_registered",
      "setup.cli_removed",
      "setup.remove",
    ]);
  });
});

describe("bun run admin login", () => {
  it("signs staff in through the loopback with PKCE; the CLI then acts as them, with their scopes", async () => {
    const { w } = await world();
    const tokens = await login(w, ADMIN);
    expect(tokens.refreshToken).toBeTruthy();

    const caller = await callerFor(w, tokens.accessToken);
    expect(caller.ok).toBe(true);
    if (!caller.ok) {
      return;
    }
    expect(caller.credential).toMatchObject({
      kind: "cli-token",
      email: ADMIN,
      clientId: CLIENT_ID,
    });
    const context = { credential: caller.credential, env: w.env, request: caller.request };
    const me = await call(router.account.me, {}, { context });
    expect(me).toMatchObject({ signedIn: false, actingAs: ADMIN });
    expect([...me.scopes].sort()).toEqual([...ADMIN_SCOPES].sort());
    expect(
      (await call(router.clients.list, {}, { context })).items.map((c) => c.clientId),
    ).toContain(CLIENT_ID);
    // A write procedure's audit row names the person, not the first ADMIN_EMAILS entry.
    await call(router.users.staff.add, { email: "new.staff@example.com" }, { context });
    expect(
      await row(fx.db, "SELECT actorEmail FROM audit_log WHERE action = 'staff.added'"),
    ).toEqual({ actorEmail: ADMIN });
  });

  it("refuses someone who isn't staff at the browser, before any token exists", async () => {
    const { w } = await world();
    await expect(login(w, USER)).rejects.toThrow(/Only staff can sign in/);
    expect(
      await row(fx.db, "SELECT COUNT(*) AS n FROM oauthAccessToken WHERE clientId = ?", CLIENT_ID),
    ).toEqual({ n: 0 });
  });

  it("refreshes before expiry, signs out by revoking, and forgets a refused refresh", async () => {
    const { w } = await world();
    const tokens = await login(w, ADMIN);
    const file = signInFile(home, "production");
    forgetSignIn(file, null);
    saveSignIn(file, BASE, {
      clientId: CLIENT_ID,
      email: ADMIN,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      savedAt: Date.now(),
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".remy-id")).mode & 0o777).toBe(0o700);

    // Still fresh: the same token, no request.
    const same = await freshAccessToken(file, BASE, localFetch(w));
    expect(same).toMatchObject({ ok: true, accessToken: tokens.accessToken });
    // Within the margin: a new access token and a rotated refresh token, saved.
    const near = await freshAccessToken(file, BASE, localFetch(w), {
      now: tokens.expiresAt - REFRESH_MARGIN_MS + 1,
    });
    expect(near.ok).toBe(true);
    const saved = readSignIn(file, BASE);
    expect(saved?.accessToken).not.toBe(tokens.accessToken);
    expect(saved?.refreshToken).not.toBe(tokens.refreshToken);
    expect((await callerFor(w, saved?.accessToken ?? "")).ok).toBe(true);

    // `logout`: both revoked; the access token is no longer taken and the refresh is refused.
    expect(
      await revokeToken(BASE, CLIENT_ID, saved?.accessToken ?? "", "access_token", localFetch(w)),
    ).toBe(true);
    expect(
      await revokeToken(BASE, CLIENT_ID, saved?.refreshToken ?? "", "refresh_token", localFetch(w)),
    ).toBe(true);
    const refused = await callerFor(w, saved?.accessToken ?? "");
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.response.status).toBe(401);
      expect(refused.response.headers.get("www-authenticate")).toContain("invalid_token");
    }
    const ended = await freshAccessToken(file, BASE, localFetch(w), { force: true });
    expect(ended).toMatchObject({ ok: false, forgotten: true });
    expect(readSignIns(file)).toEqual({});
  });

  it("ends every command-line sign-in when the item is removed", async () => {
    const { w } = await world();
    const tokens = await login(w, ADMIN);
    expect((await callerFor(w, tokens.accessToken)).ok).toBe(true);
    await call(router.setup.remove, { id: "cli" }, { context: staffContext(w) });
    expect((await callerFor(w, tokens.accessToken)).ok).toBe(false);
  });

  it("asks for the client's own scopes and a loopback redirect on the port it listens on", () => {
    const url = new URL(authorizeUrl(BASE, CLIENT_ID, "http://127.0.0.1:4321/callback", "s", "c"));
    expect(url.pathname).toBe("/api/auth/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: "http://127.0.0.1:4321/callback",
      scope: REMY_ID_CLI_SCOPES.join(" "),
      state: "s",
      code_challenge: "c",
      code_challenge_method: "S256",
    });
  });
});

function facts(over: Partial<BearerFacts>): BearerFacts {
  return {
    clientId: CLIENT_ID,
    userId: "u1",
    email: ADMIN,
    scopes: ["openid"],
    audiences: [],
    ...over,
  };
}

describe("which tokens /api/rpc takes as a command-line sign-in", () => {
  it("only the target's own command-line client's, for a person, with no audience", () => {
    expect(cliBearerDecision(facts({}), SITE)).toEqual({
      ok: true,
      credential: { kind: "cli-token", userId: "u1", email: ADMIN, clientId: CLIENT_ID },
    });
    expect(cliBearerDecision(null, SITE).ok).toBe(false);
    // The MCP connector's token belongs to /api/mcp, an app's to the app.
    expect(cliBearerDecision(facts({ clientId: REMY_ID_MCP_CLIENT_ID }), SITE).ok).toBe(false);
    expect(cliBearerDecision(facts({ clientId: "some-app" }), SITE).ok).toBe(false);
    expect(cliBearerDecision(facts({ audiences: [SITE.mcpUrl] }), SITE).ok).toBe(false);
    // Staging's client is not production's.
    const staging = remyIdSite(deriveTarget("staging"));
    expect(cliBearerDecision(facts({}), staging).ok).toBe(false);
  });
});
