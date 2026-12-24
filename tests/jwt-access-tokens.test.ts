// JWT access tokens for Remy apps (src/lib/app-resource.ts), through the REAL src/auth.ts
// (tests/auth-harness.ts) over Void's local D1: an app registered through "add app" asks for its
// resource (`api://<app>`), gets an RFC 9068 access token its API can check locally against
// /api/auth/jwks, and Remy ID writes no access-token row for it. Also: only the app's own clients
// may ask for its resource, a key gone from the JWKS takes its tokens with it, a disabled person's
// refresh is refused (the token they hold lasts at most APP_ACCESS_TOKEN_SECONDS), and apps.remove
// takes the resource away.
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import type { JSONWebKeySet } from "jose";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { verifyAccessToken as clientVerify } from "../clients/js/src/verify";
import { addApp, removeApp } from "../src/lib/app-registry";
import { APP_ACCESS_TOKEN_SECONDS, appResource } from "../src/lib/app-resource";
import { updateClient } from "../src/lib/clients";
import { disableUser } from "../src/lib/identity-lifecycle";
import { revokeKey } from "../src/lib/keys";
import { Browser, Mailbox, authWorld, insertClient, pkce } from "./auth-harness";
import type { AuthWorld, Pkce } from "./auth-harness";
import { exec, row, rows, setupTestEnv } from "./_env";

const BASE = "http://localhost:5197";
const ISSUER = `${BASE}/api/auth`;
const USERINFO = `${ISSUER}/oauth2/userinfo`;
const ADMIN = "admin@remy-id.test";
const USER = "someone@remy-id.test";
const META = { ip: null, country: null, userAgent: null };
const SCOPE = "openid profile email offline_access";
const APP_ID = "example";
const RESOURCE = appResource(APP_ID);
const BUNDLE = "net.ubuntusoftware.remyid.example";
const NATIVE = "example-app";
const NATIVE_REDIRECT = `${BUNDLE}:/oauth/callback`;
const WEB = "example";
const WEB_REDIRECT = "https://example.test/api/auth/callback/remy-id";

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());

const TokensSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  id_token: z.string(),
  token_type: z.string(),
  expires_in: z.number(),
  scope: z.string(),
});
const ErrorSchema = z.object({ error: z.string(), error_description: z.string().optional() });
const ClaimsSchema = z.object({
  iss: z.string(),
  sub: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  iat: z.number(),
  jti: z.string(),
  client_id: z.string(),
  azp: z.string(),
  scope: z.string(),
  sid: z.string().optional(),
});

/** One remy-id with the app "example": a native client and a web client, both past consent. */
async function world() {
  const w = await authWorld(fx, ADMIN, {}, BASE);
  const added = await addApp(
    { env: w.env, actorEmail: ADMIN, meta: META, origin: BASE, redirects: { local: true } },
    {
      id: APP_ID,
      name: "Remy ID Example",
      native: { ios: { bundleId: BUNDLE, apple: false }, desktop: { loopback: true } },
      web: { redirectUris: [WEB_REDIRECT] },
    },
  );
  // First-party: no consent screen (that flow is tested in native-clients.test.ts).
  for (const clientId of [NATIVE, WEB]) {
    await updateClient({ clientId, skipConsent: true }, ADMIN, META, { local: true });
  }
  return { w, added, webSecret: added.webClientSecret ?? "" };
}

type World = Awaited<ReturnType<typeof world>>;

/** The system browser: email-code sign-in with the signed OAuth query, as /sign-in does it. */
class SystemBrowser extends Browser {
  async signInTo(email: string, oauthQuery: string): Promise<string> {
    this.mail.clear();
    await this.postJson("/email-otp/send-verification-otp", { email, type: "sign-in" });
    const otp = /\d{6}/.exec(this.mail.sent.find((m) => m.to === email)?.text ?? "")?.[0] ?? "";
    const res = await this.postJson("/sign-in/email-otp", { email, otp, oauth_query: oauthQuery });
    expect(res.status).toBe(200);
    return z.object({ url: z.string() }).parse(await res.json()).url;
  }
}

interface Flow {
  clientId: string;
  redirectUri: string;
  resource?: string;
}

function authorizePath(flow: Flow, p: Pkce): string {
  return `/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: flow.clientId,
    redirect_uri: flow.redirectUri,
    scope: SCOPE,
    state: "state-1",
    code_challenge: p.challenge,
    code_challenge_method: "S256",
    ...(flow.resource ? { resource: flow.resource } : null),
  }).toString()}`;
}

/** Signs USER in from a fresh browser; the callback's query (code, or error). */
async function signIn(w: AuthWorld, flow: Flow) {
  const browser = new SystemBrowser(w, mail);
  const p = pkce();
  const res = await browser.send(authorizePath(flow, p));
  const at = new URL(res.headers.get("location") ?? "", BASE);
  if (at.pathname !== "/sign-in") {
    return { p, status: res.status, params: at.searchParams, browser };
  }
  const location = await browser.signInTo(USER, at.search.slice(1));
  const params = new URLSearchParams(location.slice(location.indexOf("?") + 1));
  return { p, status: res.status, params, browser };
}

function post(
  w: AuthWorld,
  path: string,
  form: Record<string, string>,
  basic?: { clientId: string; secret: string },
): Promise<Response> {
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
  if (basic) {
    headers.set("authorization", `Basic ${btoa(`${basic.clientId}:${basic.secret}`)}`);
  }
  return w.handle(
    new Request(`${ISSUER}${path}`, { method: "POST", headers, body: new URLSearchParams(form) }),
  );
}

/** The native app's sign-in: authorize with the resource, then the public code exchange. */
async function nativeTokens(t: World, resource: string | null = RESOURCE) {
  const flow = { clientId: NATIVE, redirectUri: NATIVE_REDIRECT, resource: resource ?? undefined };
  const { p, params } = await signIn(t.w, flow);
  const res = await post(t.w, "/oauth2/token", {
    grant_type: "authorization_code",
    code: params.get("code") ?? "",
    redirect_uri: NATIVE_REDIRECT,
    client_id: NATIVE,
    code_verifier: p.verifier,
  });
  expect(res.status).toBe(200);
  return TokensSchema.parse(await res.json());
}

function refresh(t: World, refreshToken: string): Promise<Response> {
  return post(t.w, "/oauth2/token", {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: NATIVE,
  });
}

async function jwksOf(w: AuthWorld): Promise<JSONWebKeySet> {
  const res = await w.handle(new Request(`${ISSUER}/jwks`));
  const body: JSONWebKeySet = await res.json();
  return body;
}

/** What the app's API does with the access token: check it locally against the JWKS. */
async function verifyAsApi(w: AuthWorld, token: string, audience = RESOURCE) {
  const { payload } = await jwtVerify(token, createLocalJWKSet(await jwksOf(w)), {
    issuer: ISSUER,
    audience,
    typ: "at+jwt",
    algorithms: ["EdDSA"],
  });
  return ClaimsSchema.parse(payload);
}

function userinfo(w: AuthWorld, token: string): Promise<Response> {
  return w.handle(new Request(USERINFO, { headers: { authorization: `Bearer ${token}` } }));
}

/** The one row `query` returns (fails the test when there is none). */
async function one<T>(db: typeof fx.db, query: string, ...values: Array<unknown>): Promise<T> {
  const found = await row<T>(db, query, ...values);
  if (!found) {
    throw new Error(`no row for ${query}`);
  }
  return found;
}

async function accessTokenRows(): Promise<number> {
  return (await one<{ n: number }>(fx.db, "SELECT count(*) AS n FROM oauthAccessToken")).n;
}

describe("an app's access token is a JWT for its resource", () => {
  it("carries iss, aud, sub, client_id, scope, sid and a 15-minute exp, signed by a key in the JWKS", async () => {
    const t = await world();
    const tokens = await nativeTokens(t);
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.expires_in).toBe(APP_ACCESS_TOKEN_SECONDS);

    const header = decodeProtectedHeader(tokens.access_token);
    expect(header).toMatchObject({ alg: "EdDSA", typ: "at+jwt" });
    expect((await jwksOf(t.w)).keys.map((key) => key.kid)).toContain(header.kid);

    const claims = await verifyAsApi(t.w, tokens.access_token);
    const user = await one<{ id: string }>(fx.db, "SELECT id FROM user WHERE email = ?", USER);
    const session = await one<{ id: string }>(fx.db, "SELECT id FROM session");
    expect(claims).toMatchObject({
      iss: ISSUER,
      sub: user.id,
      aud: [RESOURCE, USERINFO],
      client_id: NATIVE,
      azp: NATIVE,
      scope: SCOPE,
      sid: session.id,
    });
    expect(claims.exp - claims.iat).toBe(APP_ACCESS_TOKEN_SECONDS);
    // Another app's API refuses it.
    await expect(verifyAsApi(t.w, tokens.access_token, appResource("other"))).rejects.toThrow();
    // The shared client's verifier (clients/js/src/verify.ts) accepts the real thing too.
    const jwks = { keys: (await jwksOf(t.w)).keys.map((k) => ({ ...k, kty: String(k.kty) })) };
    expect(
      await clientVerify(tokens.access_token, jwks, { issuer: ISSUER, audience: RESOURCE }),
    ).toMatchObject({ sub: user.id, client_id: NATIVE });
    await expect(
      clientVerify(tokens.access_token, jwks, { issuer: ISSUER, audience: appResource("other") }),
    ).rejects.toMatchObject({ code: "access_token", reason: "audience" });
    // Remy ID writes no row for it; the refresh token remembers the resource.
    expect(await accessTokenRows()).toBe(0);
    const [stored] = await rows<{ resources: string }>(
      fx.db,
      "SELECT resources FROM oauthRefreshToken",
    );
    expect(stored.resources).toContain(RESOURCE);
  });

  it("works at userinfo, refreshes into another JWT, and the web client may introspect it", async () => {
    const t = await world();
    const tokens = await nativeTokens(t);
    const info = await userinfo(t.w, tokens.access_token);
    expect(info.status).toBe(200);
    expect(z.object({ email: z.string() }).parse(await info.json()).email).toBe(USER);

    const res = await refresh(t, tokens.refresh_token);
    expect(res.status).toBe(200);
    const next = TokensSchema.parse(await res.json());
    expect((await verifyAsApi(t.w, next.access_token)).client_id).toBe(NATIVE);
    expect(await accessTokenRows()).toBe(0);

    // The app's backend (its web client, linked to the resource) may ask Remy ID for a live
    // answer about a token its native client got (RFC 7662).
    const introspected = await post(
      t.w,
      "/oauth2/introspect",
      { token: next.access_token, token_type_hint: "access_token" },
      { clientId: WEB, secret: t.webSecret },
    );
    expect(
      z.object({ active: z.boolean(), client_id: z.string() }).parse(await introspected.json()),
    ).toEqual(expect.objectContaining({ active: true, client_id: NATIVE }));
  });

  it("goes to the app's web client too (client_secret_basic)", async () => {
    const t = await world();
    const { p, params } = await signIn(t.w, {
      clientId: WEB,
      redirectUri: WEB_REDIRECT,
      resource: RESOURCE,
    });
    const res = await post(
      t.w,
      "/oauth2/token",
      {
        grant_type: "authorization_code",
        code: params.get("code") ?? "",
        redirect_uri: WEB_REDIRECT,
        code_verifier: p.verifier,
        resource: RESOURCE,
      },
      { clientId: WEB, secret: t.webSecret },
    );
    expect(res.status).toBe(200);
    const tokens = TokensSchema.parse(await res.json());
    expect((await verifyAsApi(t.w, tokens.access_token)).azp).toBe(WEB);
  });

  it("stays opaque without a resource (as before)", async () => {
    const t = await world();
    const tokens = await nativeTokens(t, null);
    expect(tokens.access_token.split(".")).toHaveLength(1);
    expect(tokens.expires_in).toBe(3600);
    expect(await accessTokenRows()).toBe(1);
  });
});

describe("only the app's own clients may ask for its resource", () => {
  it("refuses another client at /oauth2/authorize and at /oauth2/token", async () => {
    const t = await world();
    const other = await insertClient(fx.db, "other-app");
    const authorize = await signIn(t.w, {
      clientId: other.clientId,
      redirectUri: other.redirectUri,
      resource: RESOURCE,
    });
    expect(authorize.status).toBe(302);
    expect(authorize.params.get("error")).toBe("invalid_target");

    // A code asked for without the resource can't pick it up at the token endpoint either.
    const { p, params } = await signIn(t.w, {
      clientId: other.clientId,
      redirectUri: other.redirectUri,
    });
    const res = await post(t.w, "/oauth2/token", {
      grant_type: "authorization_code",
      code: params.get("code") ?? "",
      redirect_uri: other.redirectUri,
      code_verifier: p.verifier,
      client_id: other.clientId,
      client_secret: other.secret,
      resource: RESOURCE,
    });
    expect(res.status).toBe(400);
    expect(ErrorSchema.parse(await res.json()).error).toBe("invalid_target");
  });

  it("refuses the app's own client another app's resource", async () => {
    const t = await world();
    await addApp(
      { env: t.w.env, actorEmail: ADMIN, meta: META, origin: BASE, redirects: { local: true } },
      { id: "second", name: "Second", native: { desktop: { loopback: true } } },
    );
    const tokens = await nativeTokens(t);
    const res = await post(t.w, "/oauth2/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: NATIVE,
      resource: appResource("second"),
    });
    expect(ErrorSchema.parse(await res.json()).error).toBe("invalid_target");
  });
});

describe("revocation", () => {
  it("a revoked key takes its tokens with it; the next token is signed by a new key", async () => {
    const t = await world();
    const tokens = await nativeTokens(t);
    const { kid } = decodeProtectedHeader(tokens.access_token);
    expect(kid).toBeTruthy();
    // keys.revoke (src/lib/keys.ts): its public half leaves /api/auth/jwks at once.
    await revokeKey(kid ?? "", ADMIN, META);
    expect((await jwksOf(t.w)).keys.map((key) => key.kid)).not.toContain(kid);
    await expect(verifyAsApi(t.w, tokens.access_token)).rejects.toThrow();
    expect((await userinfo(t.w, tokens.access_token)).status).toBe(401);

    const res = await refresh(t, tokens.refresh_token);
    expect(res.status).toBe(200);
    const next = TokensSchema.parse(await res.json());
    expect(decodeProtectedHeader(next.access_token).kid).not.toBe(kid);
    expect((await verifyAsApi(t.w, next.access_token)).client_id).toBe(NATIVE);
  });

  it("a disabled person gets no refresh; the token they hold ends within APP_ACCESS_TOKEN_SECONDS", async () => {
    const t = await world();
    const tokens = await nativeTokens(t);
    const user = await one<{ id: string }>(fx.db, "SELECT id FROM user WHERE email = ?", USER);
    await disableUser(
      {
        env: t.w.env,
        signer: () => Promise.reject(new Error("no app is told in this test")),
        defer: () => undefined,
        meta: META,
      },
      { userId: user.id, actorEmail: ADMIN },
    );
    const res = await refresh(t, tokens.refresh_token);
    expect(res.status).toBe(400);
    expect(ErrorSchema.parse(await res.json()).error).toBe("invalid_grant");
    // Remy ID itself refuses the token at once (its session is gone)...
    expect((await userinfo(t.w, tokens.access_token)).status).toBe(401);
    // ...but an API checking it locally can't know: the gap is the token's lifetime.
    const claims = await verifyAsApi(t.w, tokens.access_token);
    expect(claims.exp - claims.iat).toBe(APP_ACCESS_TOKEN_SECONDS);
  });
});

describe("the resource follows the app", () => {
  it("apps.add creates it linked to the app's clients; apps.remove deletes it", async () => {
    const t = await world();
    expect(t.added.config.resource).toBe(RESOURCE);
    expect(JSON.parse(t.added.config.tauriConf)).toMatchObject({
      "remy-id": { clientId: NATIVE, resource: RESOURCE },
    });
    expect(t.added.app.resource).toBe(RESOURCE);
    expect(t.added.app.problems).not.toContainEqual(expect.stringContaining(RESOURCE));
    const resource = await one<{ accessTokenTtl: number; allowedScopes: string }>(
      fx.db,
      "SELECT accessTokenTtl, allowedScopes FROM oauthResource WHERE identifier = ?",
      RESOURCE,
    );
    expect(resource.accessTokenTtl).toBe(APP_ACCESS_TOKEN_SECONDS);
    expect(JSON.parse(resource.allowedScopes)).toEqual(SCOPE.split(" "));
    const links = await rows<{ clientId: string }>(
      fx.db,
      "SELECT clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId",
      RESOURCE,
    );
    expect(links.map((link) => link.clientId)).toEqual([WEB, NATIVE]);

    for (const clientId of [NATIVE, WEB]) {
      await updateClient({ clientId, disabled: true }, ADMIN, META, { local: true });
    }
    await removeApp({ env: t.w.env, actorEmail: ADMIN, meta: META }, APP_ID);
    expect(
      await rows(fx.db, "SELECT identifier FROM oauthResource WHERE identifier = ?", RESOURCE),
    ).toEqual([]);
    expect(await rows(fx.db, "SELECT clientId FROM oauthClientResource")).toEqual([]);
  });

  it("an app from before (no resource row) says so, and apps.update creates it", async () => {
    const t = await world();
    await exec(fx.db, "DELETE FROM oauthResource WHERE identifier = ?", RESOURCE);
    const { updateApp } = await import("../src/lib/app-registry");
    const ctx = { env: t.w.env, actorEmail: ADMIN, meta: META, origin: BASE };
    const { appView, readApp } = await import("../src/lib/app-registry");
    const before = await readApp(APP_ID);
    expect(before).not.toBeNull();
    if (!before) {
      return;
    }
    expect((await appView(before, t.w.env)).problems).toContainEqual(
      expect.stringContaining(RESOURCE),
    );
    const updated = await updateApp(ctx, { id: APP_ID, name: "Remy ID Example" });
    expect(updated.app.problems).not.toContainEqual(expect.stringContaining(RESOURCE));
    expect((await nativeTokens(t)).access_token.split(".")).toHaveLength(3);
  });
});
