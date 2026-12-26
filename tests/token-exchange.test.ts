// The token-exchange grant (server/lib/token-exchange.ts, plans/mobile-sign-in.md) through the REAL
// src/auth.ts (tests/auth-harness.ts), against the fake Apple and the fake Google: an app
// registered through "add app" (server/lib/app-registry.ts) trades a native Sign in with Apple code
// (or a Google ID token) for Remy ID tokens, refreshes, signs out, and every refusal the plan
// lists is refused with its OAuth error. Better Auth's and the grant's provider calls use the
// global fetch, so it points at the fakes for each test.
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import type { D1Row } from "../cli/cloudflare/d1";
import { resetAppleCachesForTests } from "../server/lib/auth/apple";
import { addApp, removeApp } from "../server/lib/admin/app-registry";
import { appResource } from "../server/lib/admin/app-resource";
import { registerClient, updateClient } from "../server/lib/admin/clients";
import { deleteUserByAdmin, disableUser } from "../server/lib/account/identity-lifecycle";
import {
  listProviderRevocations,
  retryProviderRevocations,
} from "../server/lib/auth/provider-revocations";
import { setClientStaffOnly } from "../server/lib/admin/policy";
import {
  ACCESS_TOKEN_TYPE,
  APPLE_CODE_TOKEN_TYPE,
  ID_TOKEN_TOKEN_TYPE,
} from "../server/lib/auth/token-exchange";
import { TOKEN_EXCHANGE_GRANT } from "../server/lib/admin/app-registry";
import { BASE, SCOPE, authWorld } from "./auth-harness";
import type { AuthWorld } from "./auth-harness";
import { createFakeApple } from "./_fake-apple";
import type { FakeApple } from "./_fake-apple";
import { createFakeGoogle } from "./_fake-google";
import type { FakeGoogle } from "./_fake-google";
import { exec, rows as d1Rows, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const SERVICES_ID = "net.example.remy-id";
/** Placeholders: no app id is final, nothing is registered with Apple or Google. */
const BUNDLE_ID = "net.ubuntusoftware.remyid.example";
const PACKAGE = "net.ubuntusoftware.remyid.example";
const GOOGLE_WEB = "111111111111-web0remyid.apps.googleusercontent.com";
const GOOGLE_ANDROID = "111111111111-android0example.apps.googleusercontent.com";
const APP_ID = "example";
const CLIENT_ID = "example-app";
const APPLE_SUB = "001234.0f9e8d7c6b5a49382716.0042";
const RELAY = "k3x9@privaterelay.appleid.com";
const META = { ip: null, country: null, userAgent: null };

const TokensSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  id_token: z.string(),
  token_type: z.string(),
  scope: z.string(),
  issued_token_type: z.string().optional(),
  remy_identity_created: z.literal(true).optional(),
});
const ErrorSchema = z.object({ error: z.string(), error_description: z.string().optional() });
const ClaimsSchema = z.record(z.string(), z.json());
/**
 * A JWT's claims. Decoded without Buffer: void/db's and void/email/testing's types load
 * @cloudflare/workers-types into the tests program, whose global `Buffer: any` hides Node's type.
 */
const claimsOf = (jwt: string) => {
  const base64 = (jwt.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  return ClaimsSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
};

const sha256hex = (value: string) => createHash("sha256").update(value).digest("hex");
const rawNonce = () => randomBytes(32).toString("base64url");

const realFetch = globalThis.fetch;

const fx = setupTestEnv();

beforeEach(() => {
  resetAppleCachesForTests();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

interface World {
  w: AuthWorld;
  apple: FakeApple;
  google: FakeGoogle;
}

async function world(options: { apple?: boolean } = {}): Promise<World> {
  const apple = await createFakeApple({ servicesId: SERVICES_ID });
  apple.registerClient({ clientId: BUNDLE_ID, kind: "app" });
  const google = await createFakeGoogle();
  const appleFetch = apple.asGlobalFetch();
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : "url" in input ? input.url : input.href;
      return url.startsWith("https://www.googleapis.com/")
        ? google.fetch(url, init)
        : appleFetch(input, init);
    },
    { preconnect: realFetch.preconnect },
  );
  const s = apple.settings();
  const w = await authWorld(fx, ADMIN, {
    GOOGLE_CLIENT_ID: GOOGLE_WEB,
    GOOGLE_CLIENT_SECRET: "google-web-secret",
    ...(options.apple === false
      ? null
      : {
          APPLE_CLIENT_ID: s.servicesId,
          APPLE_TEAM_ID: s.teamId,
          APPLE_KEY_ID: s.keyId,
          APPLE_PRIVATE_KEY: s.privateKeyPem,
        }),
  });
  await addApp(
    {
      env: w.env,
      actorEmail: ADMIN,
      meta: META,
      origin: BASE,
      redirects: { local: true },
    },
    {
      id: APP_ID,
      name: "Remy ID Example",
      native: {
        ios: { bundleId: BUNDLE_ID, apple: true },
        android: { packageName: PACKAGE, googleClientIds: [GOOGLE_ANDROID], certSha1s: [] },
        desktop: { loopback: true },
      },
    },
  );
  return { w, apple, google };
}

function post(t: World, path: string, form: Record<string, string>): Promise<Response> {
  return t.w.handle(
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    }),
  );
}

function exchange(t: World, form: Record<string, string>, clientId = CLIENT_ID) {
  return post(t, "/oauth2/token", {
    grant_type: TOKEN_EXCHANGE_GRANT,
    client_id: clientId,
    scope: SCOPE,
    ...form,
  });
}

/** What the app sends after Apple's sheet: the code Apple gave it, bound to SHA-256(nonce). */
function appleCode(
  t: World,
  nonce: string,
  opts: { sub?: string; email?: string; boundNonce?: string } = {},
) {
  return t.apple.issueCode({
    clientId: BUNDLE_ID,
    // Native codes come without a redirect URI, and are redeemed without one.
    redirectUri: "",
    sub: opts.sub ?? APPLE_SUB,
    email: opts.email ?? RELAY,
    isPrivateEmail: true,
    nonce: opts.boundNonce ?? sha256hex(nonce),
  });
}

async function appleExchange(t: World, opts: { sub?: string; email?: string; name?: string } = {}) {
  const nonce = rawNonce();
  return exchange(t, {
    subject_token: appleCode(t, nonce, opts),
    subject_token_type: APPLE_CODE_TOKEN_TYPE,
    nonce,
    ...(opts.name ? { name: opts.name } : null),
  });
}

async function refusal(res: Response) {
  return { status: res.status, ...ErrorSchema.parse(await res.json()) };
}

function rows<T = D1Row>(t: World, sql: string, ...values: Array<string>): Promise<Array<T>> {
  return d1Rows<T>(t.w.db, sql, ...values);
}

async function googleExchange(
  t: World,
  claims: Partial<Parameters<FakeGoogle["idToken"]>[0]> = {},
  nonce = rawNonce(),
) {
  const token = await t.google.idToken({
    aud: GOOGLE_WEB,
    azp: GOOGLE_ANDROID,
    email: "person@gmail.test",
    nonce: sha256hex(nonce),
    ...claims,
  });
  return exchange(t, { subject_token: token, subject_token_type: ID_TOKEN_TOKEN_TYPE, nonce });
}

/** Apple's revoke endpoint is unreachable while `down.on`; everything else still answers. */
function appleRevokeOutage() {
  const working = globalThis.fetch;
  const down = { on: true };
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : "url" in input ? input.url : input.href;
      if (down.on && url.endsWith("/auth/revoke")) {
        throw new TypeError("fetch failed");
      }
      return working(input, init);
    },
    { preconnect: realFetch.preconnect },
  );
  return down;
}

async function deleteSignedInPerson(t: World) {
  const [user] = await rows<{ id: string; email: string }>(t, "SELECT id, email FROM user");
  const deps = {
    env: t.w.env,
    signer: () => Promise.reject(new Error("no app is told in this test")),
    defer: () => undefined,
    meta: META,
  };
  await disableUser(deps, { userId: user.id, actorEmail: ADMIN });
  return { user, result: await deleteUserByAdmin(deps, { userId: user.id, actorEmail: ADMIN }) };
}

const auditOf = (t: World, action: string) =>
  rows<{ target: string; detail: string }>(
    t,
    "SELECT target, detail FROM audit_log WHERE action = ? ORDER BY rowid",
    action,
  );

const appleRefreshTokens = (t: World) =>
  [...t.apple.tokens.entries()].filter(([, token]) => token.kind === "refresh_token");

describe("token exchange: Sign in with Apple in the app", () => {
  it("is advertised in discovery; trades the code for Remy ID tokens, keeps Apple's refresh token, refreshes and signs out", async () => {
    const t = await world();
    // The shared client checks discovery before using the native sheet.
    const discovery = await t.w.handle(
      new Request(`${BASE}/api/auth/.well-known/openid-configuration`),
    );
    const meta = z
      .object({ grant_types_supported: z.array(z.string()) })
      .parse(await discovery.json());
    expect(meta.grant_types_supported).toContain(TOKEN_EXCHANGE_GRANT);

    const res = await appleExchange(t, { name: "Somchai" });
    expect(res.status).toBe(200);
    const tokens = TokensSchema.parse(await res.json());
    expect(tokens.issued_token_type).toBe(ACCESS_TOKEN_TYPE);
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.scope).toBe(SCOPE);

    const [user] = await rows<{ id: string; email: string; name: string; emailVerified: number }>(
      t,
      "SELECT id, email, name, emailVerified FROM user",
    );
    expect(user).toMatchObject({ email: RELAY, name: "Somchai", emailVerified: 1 });
    const claims = claimsOf(tokens.id_token);
    expect(claims.sub).toBe(user.id);
    expect(claims.aud).toBe(CLIENT_ID);
    expect(
      await rows(t, "SELECT providerId, accountId FROM account WHERE userId = ?", user.id),
    ).toEqual([{ providerId: "apple", accountId: APPLE_SUB }]);

    // Apple was asked with the bundle id as client_id and no redirect_uri.
    const redeem = t.apple.calls.find((c) => c.path === "/auth/token");
    expect(redeem?.form.client_id).toBe(BUNDLE_ID);
    expect(redeem?.form.redirect_uri).toBeUndefined();
    // Its refresh token is kept per bundle id, encrypted.
    const grants = await rows<{ appleClientId: string; refreshToken: string }>(
      t,
      "SELECT appleClientId, refreshToken FROM apple_grant WHERE userId = ?",
      user.id,
    );
    expect(grants).toHaveLength(1);
    expect(grants[0].appleClientId).toBe(BUNDLE_ID);
    expect(t.apple.tokens.has(grants[0].refreshToken)).toBe(false);
    // Identity notices reach the app from now on; the sign-in is audited.
    expect(
      await rows(t, "SELECT clientId FROM user_client_link WHERE userId = ?", user.id),
    ).toEqual([{ clientId: CLIENT_ID }]);
    const audit = await rows<{ action: string; target: string; detail: string }>(
      t,
      "SELECT action, target, detail FROM audit_log WHERE action = 'auth.sign_in'",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].target).toBe("apple-native");
    expect(audit[0].detail).toContain(CLIENT_ID);

    const refreshed = await post(t, "/oauth2/token", {
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    const next = TokensSchema.parse(await refreshed.json());

    const revoked = await post(t, "/oauth2/revoke", {
      client_id: CLIENT_ID,
      token: next.refresh_token,
      token_type_hint: "refresh_token",
    });
    expect(revoked.status).toBe(200);
    const after = await post(t, "/oauth2/token", {
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      refresh_token: next.refresh_token,
    });
    expect((await refusal(after)).error).toBe("invalid_grant");
  });

  it("signs the same person in again (Apple leaves the name out after the first time)", async () => {
    const t = await world();
    const first = await appleExchange(t, { name: "Somchai" });
    expect(first.status).toBe(200);
    // The sign-in that created the Remy ID says so (the shared client's isNew); later ones don't.
    expect(TokensSchema.parse(await first.json()).remy_identity_created).toBe(true);
    const again = await appleExchange(t);
    expect(again.status).toBe(200);
    expect(TokensSchema.parse(await again.json())).not.toHaveProperty("remy_identity_created");
    expect(await rows(t, "SELECT id FROM user")).toHaveLength(1);
    expect(await rows(t, "SELECT name FROM user")).toEqual([{ name: "Somchai" }]);
  });

  it("refuses a replay: the same code, and a second token for the same sub and nonce", async () => {
    const t = await world();
    const nonce = rawNonce();
    const code = appleCode(t, nonce);
    const form = { subject_token: code, subject_token_type: APPLE_CODE_TOKEN_TYPE, nonce };
    expect((await exchange(t, form)).status).toBe(200);
    expect(await refusal(await exchange(t, form))).toMatchObject({
      status: 400,
      error: "invalid_grant",
    });
    const again = await exchange(t, { ...form, subject_token: appleCode(t, nonce) });
    expect(await refusal(again)).toMatchObject({
      error: "invalid_grant",
      error_description: "This provider token was already used.",
    });
  });

  it("refuses a missing, short, wrong or raw nonce", async () => {
    const t = await world();
    const nonce = rawNonce();
    const missing = await exchange(t, {
      subject_token: appleCode(t, nonce),
      subject_token_type: APPLE_CODE_TOKEN_TYPE,
    });
    expect((await refusal(missing)).error).toBe("invalid_request");
    const short = await exchange(t, {
      subject_token: appleCode(t, "abc"),
      subject_token_type: APPLE_CODE_TOKEN_TYPE,
      nonce: "abc",
    });
    expect((await refusal(short)).error).toBe("invalid_request");
    const wrong = await exchange(t, {
      subject_token: appleCode(t, nonce),
      subject_token_type: APPLE_CODE_TOKEN_TYPE,
      nonce: rawNonce(),
    });
    expect(await refusal(wrong)).toMatchObject({
      error: "invalid_grant",
      error_description: "The nonce does not match the provider's token.",
    });
    // The provider must get SHA-256(nonce): a raw nonce in the token is readable by anyone.
    const raw = await exchange(t, {
      subject_token: appleCode(t, nonce, { boundNonce: nonce }),
      subject_token_type: APPLE_CODE_TOKEN_TYPE,
      nonce,
    });
    expect((await refusal(raw)).error).toBe("invalid_grant");
    expect(await rows(t, "SELECT id FROM user")).toHaveLength(0);
    const failed = await rows<{ target: string }>(
      t,
      "SELECT target FROM audit_log WHERE action = 'auth.sign_in_failed'",
    );
    expect(failed.length).toBe(4);
    expect(failed.every((row) => row.target === "apple-native")).toBe(true);
  });

  it("refuses a code for another app, and Apple identity tokens as the subject", async () => {
    const t = await world();
    t.apple.registerClient({ clientId: "net.example.other", kind: "app" });
    const nonce = rawNonce();
    const other = t.apple.issueCode({
      clientId: "net.example.other",
      redirectUri: "",
      sub: APPLE_SUB,
      nonce: sha256hex(nonce),
    });
    const res = await exchange(t, {
      subject_token: other,
      subject_token_type: APPLE_CODE_TOKEN_TYPE,
      nonce,
    });
    expect((await refusal(res)).error).toBe("invalid_grant");

    const idToken = await t.apple.idToken({
      aud: BUNDLE_ID,
      sub: APPLE_SUB,
      email: RELAY,
      nonce: sha256hex(nonce),
    });
    const asIdToken = await exchange(t, {
      subject_token: idToken,
      subject_token_type: ID_TOKEN_TOKEN_TYPE,
      nonce,
    });
    expect(await refusal(asIdToken)).toMatchObject({ error: "invalid_request" });
  });

  it("with the app's own resource, gives a JWT access token for it, and refreshes keep it", async () => {
    const t = await world();
    const nonce = rawNonce();
    const res = await exchange(t, {
      subject_token: appleCode(t, nonce),
      subject_token_type: APPLE_CODE_TOKEN_TYPE,
      nonce,
      resource: appResource(APP_ID),
    });
    expect(res.status).toBe(200);
    const tokens = TokensSchema.parse(await res.json());
    expect(claimsOf(tokens.access_token)).toMatchObject({
      aud: [appResource(APP_ID), `${BASE}/api/auth/oauth2/userinfo`],
      client_id: CLIENT_ID,
      scope: SCOPE,
    });
    const refreshed = await post(t, "/oauth2/token", {
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      refresh_token: tokens.refresh_token,
    });
    const next = TokensSchema.parse(await refreshed.json());
    expect(claimsOf(next.access_token).aud).toContain(appResource(APP_ID));
    expect(await rows(t, "SELECT id FROM oauthAccessToken")).toEqual([]);
  });

  it("refuses audience, another resource, actor_token and other requested token types", async () => {
    const t = await world();
    await addApp(
      { env: t.w.env, actorEmail: ADMIN, meta: META, origin: BASE, redirects: { local: true } },
      { id: "second", name: "Second", native: { desktop: { loopback: true } } },
    );
    for (const [extra, error] of [
      [{ audience: "https://other.example" }, "invalid_target"],
      [{ resource: "https://other.example" }, "invalid_target"],
      [{ resource: appResource("second") }, "invalid_target"],
      [{ actor_token: "x", actor_token_type: ID_TOKEN_TOKEN_TYPE }, "invalid_request"],
      [{ requested_token_type: ID_TOKEN_TOKEN_TYPE }, "invalid_request"],
      [{ subject_token_type: "urn:example:unknown" }, "invalid_request"],
    ] as const) {
      const nonce = rawNonce();
      const res = await exchange(t, {
        subject_token: appleCode(t, nonce),
        subject_token_type: APPLE_CODE_TOKEN_TYPE,
        nonce,
        ...extra,
      });
      expect((await refusal(res)).error, JSON.stringify(extra)).toBe(error);
    }
  });

  it("refuses a disabled identity", async () => {
    const t = await world();
    expect((await appleExchange(t)).status).toBe(200);
    const [user] = await rows<{ id: string }>(t, "SELECT id FROM user");
    await disableUser(
      {
        env: t.w.env,
        signer: () => Promise.reject(new Error("no app is told in this test")),
        defer: () => undefined,
        meta: META,
      },
      { userId: user.id, actorEmail: ADMIN },
    );
    expect(await refusal(await appleExchange(t))).toMatchObject({
      error: "invalid_grant",
      error_description: "account_disabled",
    });
  });

  it("refuses a non-staff person on a staff-only app, and lets staff in", async () => {
    const t = await world();
    await setClientStaffOnly(CLIENT_ID, true);
    expect((await refusal(await appleExchange(t))).error).toBe("access_denied");
    expect(await rows(t, "SELECT id FROM session")).toHaveLength(0);
    const staff = await appleExchange(t, { sub: "001234.staff.0001", email: ADMIN });
    expect(staff.status).toBe(200);
  });

  it("refuses clients that are not an app's native client with the grant", async () => {
    const t = await world();
    // A native client outside the registry, even with the grant.
    await registerClient(
      {
        clientId: "stray-native",
        name: "Stray",
        applicationType: "native",
        redirectUris: ["net.example.stray:/oauth/callback"],
        rotate: false,
      },
      ADMIN,
      META,
    );
    const nonce = rawNonce();
    const form = {
      subject_token: appleCode(t, nonce),
      subject_token_type: APPLE_CODE_TOKEN_TYPE,
      nonce,
    };
    expect((await refusal(await exchange(t, form, "stray-native"))).error).toBe(
      "unauthorized_client",
    );
    await exec(
      t.w.db,
      "UPDATE oauthClient SET grantTypes = ? WHERE clientId = 'stray-native'",
      JSON.stringify(["authorization_code", "refresh_token", TOKEN_EXCHANGE_GRANT]),
    );
    expect(await refusal(await exchange(t, form, "stray-native"))).toMatchObject({
      error: "unauthorized_client",
      error_description: "This client is not an app registered with Remy ID (add app).",
    });
    // A web client (confidential) never.
    await registerClient(
      {
        clientId: "a-web-app",
        name: "Web",
        redirectUris: ["https://web.example/cb"],
        rotate: false,
      },
      ADMIN,
      META,
    );
    await exec(
      t.w.db,
      "UPDATE oauthClient SET grantTypes = ? WHERE clientId = 'a-web-app'",
      JSON.stringify(["authorization_code", "refresh_token", TOKEN_EXCHANGE_GRANT]),
    );
    const web = await exchange(t, form, "a-web-app");
    expect(web.status).toBeGreaterThanOrEqual(400);
    expect(["invalid_client", "unauthorized_client"]).toContain((await refusal(web)).error);
    // Unknown client.
    expect((await exchange(t, form, "nobody")).status).toBeGreaterThanOrEqual(400);
  });

  it("refuses Apple when the app has it off, or Remy ID has no Apple key", async () => {
    const t = await world({ apple: false });
    const res = await appleExchange(t);
    expect(await refusal(res)).toMatchObject({
      error: "unauthorized_client",
      error_description: "Sign in with Apple isn't set up on Remy ID.",
    });
  });
});

describe("token exchange: Google ID token (additive; off unless an app sets Google clients)", () => {
  it("signs in with a Credential Manager token (aud = web client, azp = the app)", async () => {
    const t = await world();
    const res = await googleExchange(t);
    expect(res.status).toBe(200);
    expect(await rows(t, "SELECT email FROM user")).toEqual([{ email: "person@gmail.test" }]);
    expect(
      await rows<{ target: string }>(
        t,
        "SELECT target FROM audit_log WHERE action = 'auth.sign_in'",
      ),
    ).toEqual([{ target: "google-native" }]);
  });

  it("refuses another app's azp, another audience, an unverified email, an old or forged token", async () => {
    const t = await world();
    const cases: Array<[Partial<Parameters<FakeGoogle["idToken"]>[0]>, string]> = [
      [{ azp: "999-other.apps.googleusercontent.com" }, "azp"],
      [{ aud: "999-other.apps.googleusercontent.com" }, "not this app"],
      [{ emailVerified: false }, "verified"],
      [{ iat: Math.floor(Date.now() / 1000) - 700 }, "minutes"],
      [{ forge: true }, "signature"],
      [{ iss: "https://evil.example" }, "issued by"],
    ];
    for (const [claims, says] of cases) {
      const res = await googleExchange(t, claims);
      const body = await refusal(res);
      expect(body.error, JSON.stringify(claims)).toBe("invalid_grant");
      expect(body.error_description, JSON.stringify(claims)).toContain(says);
    }
    expect(await rows(t, "SELECT id FROM user")).toHaveLength(0);
  });
});

describe("apps.remove after sign-ins", () => {
  it("is refused while the client is enabled; then deletes it, revokes Apple and forgets the app", async () => {
    const t = await world();
    const res = await appleExchange(t);
    const tokens = TokensSchema.parse(await res.json());
    const ctx = { env: t.w.env, actorEmail: ADMIN, meta: META };
    await expect(removeApp(ctx, APP_ID)).rejects.toMatchObject({ adminStatus: 400 });

    await updateClient({ clientId: CLIENT_ID, disabled: true }, ADMIN, META);
    const removed = await removeApp(ctx, APP_ID);
    expect(removed.clients).toHaveLength(1);
    expect(removed.clients[0]).toMatchObject({ clientId: CLIENT_ID, refreshTokens: 1 });
    expect(removed.appleGrants).toEqual({ revoked: 1, failed: 0, deleted: 1 });
    expect(removed.redemptions).toBe(1);
    expect(removed.steps.map((s) => s.id)).toEqual([
      "app-apple-off",
      "app-google-delete",
      "app-gone",
    ]);
    expect(
      [...t.apple.tokens.values()].filter((x) => x.kind === "refresh_token" && x.revoked),
    ).toHaveLength(1);
    for (const table of ["app", "app_platform", "apple_grant", "token_exchange_redemption"]) {
      expect(await rows(t, `SELECT * FROM ${table}`), table).toHaveLength(0);
    }
    expect(
      await rows(t, "SELECT clientId FROM oauthClient WHERE clientId = ?", CLIENT_ID),
    ).toHaveLength(0);
    // The person stays; their app tokens are gone.
    expect(await rows(t, "SELECT id FROM user")).toHaveLength(1);
    const refresh = await post(t, "/oauth2/token", {
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      refresh_token: tokens.refresh_token,
    });
    expect(refresh.status).toBeGreaterThanOrEqual(400);
    expect((await appleExchange(t)).status).toBeGreaterThanOrEqual(400);
  });
});

describe("deleting an identity after app sign-ins (plans/mobile-sign-in.md, Account deletion)", () => {
  it("revokes the app's Apple token at once when Apple answers, and deletes apple_grant", async () => {
    const t = await world();
    expect((await appleExchange(t)).status).toBe(200);
    const { result } = await deleteSignedInPerson(t);
    expect(result.providers).toEqual([
      { provider: "apple", label: "Apple", ok: true, error: null },
    ]);
    expect(appleRefreshTokens(t).every(([, token]) => token.revoked)).toBe(true);
    expect(await rows(t, "SELECT * FROM apple_grant")).toHaveLength(0);
    expect(await rows(t, "SELECT * FROM provider_revocation")).toHaveLength(0);
  });

  it("Apple down: queues the token (encrypted), the cron retries with backoff, staff see it, then it is revoked", async () => {
    const t = await world();
    expect((await appleExchange(t)).status).toBe(200);
    const down = appleRevokeOutage();
    const { user, result } = await deleteSignedInPerson(t);

    expect(result.providers).toEqual([
      {
        provider: "apple",
        label: "Apple",
        ok: false,
        error: expect.stringContaining("retrying 1 for 24h"),
      },
    ]);
    // The purge went ahead: no user, no account row, no apple_grant row.
    expect(await rows(t, "SELECT id FROM user")).toHaveLength(0);
    expect(await rows(t, "SELECT * FROM account")).toHaveLength(0);
    expect(await rows(t, "SELECT * FROM apple_grant")).toHaveLength(0);
    expect((await auditOf(t, "user.deleted")).at(-1)?.detail).toContain(
      "could not revoke Apple sign-in",
    );

    const [queued] = await rows<{ token: string; clientId: string; attempts: number }>(
      t,
      "SELECT token, clientId, attempts FROM provider_revocation",
    );
    expect(queued).toMatchObject({ clientId: BUNDLE_ID, attempts: 1 });
    const [[plainToken]] = appleRefreshTokens(t);
    expect(queued.token).not.toContain(plainToken);

    // Staff see it in audit.notices (never the token).
    const listed = await listProviderRevocations();
    expect(listed).toEqual([
      expect.objectContaining({
        provider: "apple",
        providerLabel: "Apple",
        clientId: BUNDLE_ID,
        userId: user.id,
        email: user.email,
        attempts: 1,
        lastError: expect.stringContaining("fetch failed"),
      }),
    ]);
    expect(JSON.stringify(listed)).not.toContain(plainToken);

    // Not due yet; then due and Apple still down: attempt 2, next try later.
    const start = Date.now();
    expect(await retryProviderRevocations(t.w.env, { now: start })).toMatchObject({
      attempted: 0,
    });
    expect(await retryProviderRevocations(t.w.env, { now: start + 61_000 })).toMatchObject({
      attempted: 1,
      retrying: 1,
    });
    expect(await rows(t, "SELECT attempts FROM provider_revocation")).toEqual([{ attempts: 2 }]);

    // Apple is back: revoked, row gone, audited.
    down.on = false;
    expect(
      await retryProviderRevocations(t.w.env, { now: start + 61_000 + 5 * 60_000 + 1 }),
    ).toMatchObject({ attempted: 1, revoked: 1 });
    expect(await rows(t, "SELECT * FROM provider_revocation")).toHaveLength(0);
    expect(appleRefreshTokens(t).every(([, token]) => token.revoked)).toBe(true);
    expect(await auditOf(t, "provider.revoked")).toEqual([
      expect.objectContaining({ target: BUNDLE_ID }),
    ]);
  });

  it("gives up after 24 hours: the row goes and the failure is audited", async () => {
    const t = await world();
    expect((await appleExchange(t)).status).toBe(200);
    appleRevokeOutage();
    await deleteSignedInPerson(t);
    const later = Date.now() + 24 * 60 * 60_000 + 1;
    expect(await retryProviderRevocations(t.w.env, { now: later })).toMatchObject({
      attempted: 1,
      failed: 1,
    });
    expect(await rows(t, "SELECT * FROM provider_revocation")).toHaveLength(0);
    const [failed] = await auditOf(t, "provider.revoke_failed");
    expect(failed.target).toBe(BUNDLE_ID);
    expect(failed.detail).toContain("Gave up asking Apple");
    expect(failed.detail).toContain("Sign in with Apple");
  });
});
