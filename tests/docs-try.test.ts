// The /docs/try page's public client, a setup item that round-trips (src/lib/docs-try.ts): set up
// and removed by setup.restore / setup.remove (the Web buttons, `bun run setup docs-try`, the MCP
// tools), shown by setup.status and public.docsTry, and the whole sign-in the page runs, over the
// REAL src/auth.ts on Void's local D1: authorize with PKCE, consent, the public token exchange,
// userinfo, revocation and end-session. The page itself is a browser island (src/components/
// DocsTry.tsx); tests/unity.test.ts holds it to the contract and discovery.
import { createHash, randomBytes } from "node:crypto";
import { call } from "@orpc/server";
import { decodeJwt } from "jose";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { router } from "../src/app/router";
import { setClientFirstParty } from "../src/lib/policy";
import {
  DOCS_TRY_CLIENT_ID,
  DOCS_TRY_DETAIL,
  DOCS_TRY_PATH,
  DOCS_TRY_SCOPES,
} from "../src/lib/setup-spec";
import { setupItem } from "../src/lib/setup-checklist";
import { asAnonymous, asSession } from "./_callers";
import { BASE, Browser, ISSUER, Mailbox, authWorld } from "./auth-harness";
import type { AuthWorld } from "./auth-harness";
import { exec, rows, setupTestEnv } from "./_env";

const ADMIN = "staff@remy-id.test";
const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());

/** Where the page sends people back to on this (local) Remy ID. */
const REDIRECT = `${BASE}${DOCS_TRY_PATH}`;

/**
 * A request to /api/rpc at the local Remy ID, from its own pages (a staff session's writes must be
 * same-origin): the client then also takes its local address.
 */
function rpcRequest(path: string): Request {
  return new Request(`${BASE}/api/rpc/${path}`, { method: "POST", headers: { origin: BASE } });
}

function staff(w: AuthWorld, path = "setup/restore") {
  return asSession(ADMIN, w.env, { request: rpcRequest(path) });
}

async function rowOf(w: AuthWorld) {
  const status = await call(router.setup.status, {}, { context: staff(w, "setup/status") });
  return status.readiness.find((row) => row.id === "docs-try");
}

function docsTry(w: AuthWorld) {
  return call(
    router.public.docsTry,
    {},
    { context: asAnonymous(w.env, rpcRequest("public/docsTry")) },
  );
}

/** The browser the page runs in: email-code sign-in with the signed OAuth query, as /sign-in does. */
class PageBrowser extends Browser {
  async signInTo(email: string, oauthQuery: string): Promise<string> {
    this.mail.clear();
    expect(
      (await this.postJson("/email-otp/send-verification-otp", { email, type: "sign-in" })).status,
    ).toBe(200);
    const otp = /\d{6}/.exec(this.mail.sent.find((m) => m.to === email)?.text ?? "")?.[0] ?? "";
    const res = await this.postJson("/sign-in/email-otp", { email, otp, oauth_query: oauthQuery });
    expect(res.status).toBe(200);
    return z.object({ url: z.string() }).parse(await res.json()).url;
  }
}

function form(w: AuthWorld, path: string, body: Record<string, string>): Promise<Response> {
  return w.handle(
    new Request(`${ISSUER}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    }),
  );
}

const TokensSchema = z.object({
  access_token: z.string(),
  id_token: z.string(),
  token_type: z.string(),
  scope: z.string().optional(),
  refresh_token: z.string().optional(),
});

describe("the docs-try setup item", () => {
  it("is optional, set up and removed by the Worker itself", () => {
    expect(setupItem("docs-try")).toMatchObject({
      tier: "optional",
      command: "bun run setup docs-try",
      removeVia: "server",
      restoreVia: "server",
      removeKeys: [],
    });
  });

  it("round-trips: missing, set up, already, removed, absent; status and public.docsTry follow", async () => {
    const w = await authWorld(fx, ADMIN);
    expect(await rowOf(w)).toMatchObject({
      status: "missing",
      detail: DOCS_TRY_DETAIL.missing,
      command: "bun run setup docs-try",
    });
    expect(await docsTry(w)).toEqual({
      issuer: ISSUER,
      clientId: DOCS_TRY_CLIENT_ID,
      redirectUri: REDIRECT,
      scopes: [...DOCS_TRY_SCOPES],
      ready: false,
    });

    const restored = await call(router.setup.restore, { id: "docs-try" }, { context: staff(w) });
    expect(restored).toMatchObject({ id: "docs-try", outcome: "restored", command: null });
    expect(restored.message).toContain(REDIRECT);
    expect(await rowOf(w)).toMatchObject({
      status: "ok",
      detail: DOCS_TRY_DETAIL.ok,
      command: null,
    });
    expect((await docsTry(w)).ready).toBe(true);
    expect(
      (await call(router.setup.restore, { id: "docs-try" }, { context: staff(w) })).outcome,
    ).toBe("already");

    // What it registered: public (no secret), with the consent screen, not first party, open to all.
    const [client] = await rows<{
      tokenEndpointAuthMethod: string;
      clientSecret: string | null;
      skipConsent: number | null;
      redirectUris: string;
      scopes: string;
    }>(
      fx.db,
      "SELECT tokenEndpointAuthMethod, clientSecret, skipConsent, redirectUris, scopes FROM oauthClient WHERE clientId = ?",
      DOCS_TRY_CLIENT_ID,
    );
    expect(client).toMatchObject({ tokenEndpointAuthMethod: "none", clientSecret: null });
    expect(client?.skipConsent ? 1 : 0).toBe(0);
    expect(JSON.parse(client?.redirectUris ?? "[]")).toContain(REDIRECT);
    expect(JSON.parse(client?.scopes ?? "[]")).toEqual([...DOCS_TRY_SCOPES]);

    const removed = await call(
      router.setup.remove,
      { id: "docs-try" },
      {
        context: staff(w, "setup/remove"),
      },
    );
    expect(removed).toMatchObject({ id: "docs-try", outcome: "removed", steps: [] });
    expect(removed.message).toContain("setup.restore");
    expect(await rowOf(w)).toMatchObject({ status: "missing" });
    expect((await docsTry(w)).ready).toBe(false);
    expect(
      (await call(router.setup.remove, { id: "docs-try" }, { context: staff(w, "setup/remove") }))
        .outcome,
    ).toBe("absent");

    // One audit row per call, the exact event when something changed.
    const actions = (
      await rows<{ action: string }>(fx.db, "SELECT action FROM audit_log ORDER BY rowid")
    ).map((row) => row.action);
    expect(actions.filter((action) => action.startsWith("setup."))).toEqual([
      "setup.restore",
      "setup.remove",
    ]);
    expect(actions.length).toBe(4);
  });

  it("shows drift and a disabled client, and setting it up again repairs drift only", async () => {
    const w = await authWorld(fx, ADMIN);
    await call(router.setup.restore, { id: "docs-try" }, { context: staff(w) });

    await setClientFirstParty(DOCS_TRY_CLIENT_ID, true);
    expect(await rowOf(w)).toMatchObject({ status: "warn", detail: DOCS_TRY_DETAIL.drifted });
    expect((await docsTry(w)).ready).toBe(false);
    expect(
      (await call(router.setup.restore, { id: "docs-try" }, { context: staff(w) })).outcome,
    ).toBe("restored");
    expect(await rowOf(w)).toMatchObject({ status: "ok" });

    await exec(
      fx.db,
      "UPDATE oauthClient SET redirectUris = ? WHERE clientId = ?",
      '["https://elsewhere.example/cb"]',
      DOCS_TRY_CLIENT_ID,
    );
    expect(await rowOf(w)).toMatchObject({ status: "warn", detail: DOCS_TRY_DETAIL.drifted });
    await call(router.setup.restore, { id: "docs-try" }, { context: staff(w) });
    expect(await rowOf(w)).toMatchObject({ status: "ok" });

    await exec(fx.db, "UPDATE oauthClient SET disabled = 1 WHERE clientId = ?", DOCS_TRY_CLIENT_ID);
    expect(await rowOf(w)).toMatchObject({
      status: "warn",
      detail: DOCS_TRY_DETAIL.disabled,
      command: `bun run admin clients enable ${DOCS_TRY_CLIENT_ID}`,
    });
    // Enabling is staff's choice on /admin/clients: setting it up again leaves it disabled.
    await call(router.setup.restore, { id: "docs-try" }, { context: staff(w) });
    expect(await rowOf(w)).toMatchObject({ status: "warn", detail: DOCS_TRY_DETAIL.disabled });
  });
});

describe("the sign-in /docs/try runs", () => {
  it("is a public PKCE sign-in with consent, and gives no staff claim even to staff", async () => {
    const w = await authWorld(fx, ADMIN);
    await call(router.setup.restore, { id: "docs-try" }, { context: staff(w) });
    const page = await docsTry(w);
    expect(page.ready).toBe(true);

    // 1. Discovery, from the issuer public.docsTry gave.
    const discovery = z
      .object({
        issuer: z.string(),
        authorization_endpoint: z.string(),
        token_endpoint: z.string(),
        userinfo_endpoint: z.string(),
        revocation_endpoint: z.string(),
        end_session_endpoint: z.string(),
        jwks_uri: z.string(),
      })
      .parse(
        await (
          await w.handle(new Request(`${page.issuer}/.well-known/openid-configuration`))
        ).json(),
      );
    expect(discovery.issuer).toBe(page.issuer);

    // 2. To the authorization endpoint with PKCE S256, state and nonce.
    const verifier = randomBytes(32).toString("base64url");
    const authorize = new URL(discovery.authorization_endpoint);
    for (const [key, value] of Object.entries({
      response_type: "code",
      client_id: page.clientId,
      redirect_uri: page.redirectUri,
      scope: page.scopes.join(" "),
      state: "try-state",
      nonce: "try-nonce",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    })) {
      authorize.searchParams.set(key, value);
    }
    const browser = new PageBrowser(w, mail);
    const start = await browser.send(
      `${authorize.pathname.slice("/api/auth".length)}${authorize.search}`,
    );
    expect(start.status).toBe(302);
    const signIn = new URL(start.headers.get("location") ?? "", BASE);
    expect(signIn.pathname).toBe("/sign-in");

    // 3. Sign in, then the consent screen: the page is not Remy ID's own app.
    const afterSignIn = new URL(await browser.signInTo(ADMIN, signIn.search.slice(1)), BASE);
    expect(afterSignIn.pathname).toBe("/consent");
    expect(afterSignIn.searchParams.get("client_id")).toBe(DOCS_TRY_CLIENT_ID);
    const accepted = await browser.postJson("/oauth2/consent", {
      accept: true,
      oauth_query: afterSignIn.search.slice(1),
    });
    const back = new URL(z.object({ url: z.string() }).parse(await accepted.json()).url);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("try-state");
    const code = back.searchParams.get("code") ?? "";
    expect(code).not.toBe("");

    // 4. The public exchange: client_id and the verifier, no secret.
    const tokenPath = new URL(discovery.token_endpoint).pathname.slice("/api/auth".length);
    const issued = await form(w, tokenPath, {
      grant_type: "authorization_code",
      client_id: page.clientId,
      code,
      redirect_uri: page.redirectUri,
      code_verifier: verifier,
    });
    expect(issued.status).toBe(200);
    const tokens = TokensSchema.parse(await issued.json());
    expect(tokens.refresh_token).toBeUndefined();
    const claims = decodeJwt(tokens.id_token);
    expect(claims).toMatchObject({ iss: page.issuer, aud: DOCS_TRY_CLIENT_ID, nonce: "try-nonce" });
    // ADMIN is staff, but the page is not first party.
    expect(claims["staff"]).toBeUndefined();

    // 5. Userinfo with the access token.
    const userinfo = await w.handle(
      new Request(discovery.userinfo_endpoint, {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      }),
    );
    expect(userinfo.status).toBe(200);
    const person = z.record(z.string(), z.unknown()).parse(await userinfo.json());
    expect(person).toMatchObject({ sub: claims.sub, email: ADMIN });
    expect(person["staff"]).toBeUndefined();

    // Revoke the access token as the page's button does; userinfo then refuses it.
    const revokePath = new URL(discovery.revocation_endpoint).pathname.slice("/api/auth".length);
    expect(
      (
        await form(w, revokePath, {
          client_id: page.clientId,
          token: tokens.access_token,
          token_type_hint: "access_token",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await w.handle(
          new Request(discovery.userinfo_endpoint, {
            headers: { authorization: `Bearer ${tokens.access_token}` },
          }),
        )
      ).status,
    ).toBe(401);

    // Sign out of Remy ID too: end-session with the ID token, back to the page.
    const endSession = new URL(discovery.end_session_endpoint);
    endSession.searchParams.set("client_id", page.clientId);
    endSession.searchParams.set("id_token_hint", tokens.id_token);
    endSession.searchParams.set("post_logout_redirect_uri", page.redirectUri);
    const ended = await browser.send(
      `${endSession.pathname.slice("/api/auth".length)}${endSession.search}`,
    );
    expect([302, 303]).toContain(ended.status);
    expect(ended.headers.get("location")).toBe(page.redirectUri);
  });

  it("refuses a redirect the page doesn't own", async () => {
    const w = await authWorld(fx, ADMIN);
    await call(router.setup.restore, { id: "docs-try" }, { context: staff(w) });
    const browser = new PageBrowser(w, mail);
    const res = await browser.send(
      `/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: DOCS_TRY_CLIENT_ID,
        redirect_uri: `${BASE}/elsewhere`,
        scope: "openid",
        state: "s",
        code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"),
        code_challenge_method: "S256",
      }).toString()}`,
    );
    const location = res.headers.get("location") ?? "";
    expect(location.startsWith(`${BASE}/elsewhere`)).toBe(false);
  });
});
