import { generateKeyPairSync, sign as edSign } from "node:crypto";
import type { KeyObject } from "node:crypto";

import { beforeAll, describe, expect, it } from "bun:test";

import { RemyIdError } from "./index";
import { AccessTokenError, createAccessTokenVerifier, hasScope, verifyAccessToken } from "./verify";
import type { AccessTokenClaims, Json, Jwk, Jwks } from "./verify";

const ORIGIN = "http://localhost:5174";
const ISSUER = `${ORIGIN}/api/auth`;
const RESOURCE = "api://example";
const USERINFO = `${ISSUER}/oauth2/userinfo`;

interface TestKey {
  kid: string;
  privateKey: KeyObject;
  jwk: Jwk;
}

function newKey(kid: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const { kty = "", crv, x } = publicKey.export({ format: "jwk" });
  return { kid, privateKey, jwk: { kty, crv, x, kid, alg: "EdDSA" } };
}

const b64url = (text: string | Buffer) => Buffer.from(text).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);

interface Header {
  alg?: string;
  kid?: Json;
  typ?: Json;
}

function sign(
  key: TestKey,
  claimsObj: Record<string, Json | undefined>,
  header: Header = {},
): string {
  const h = b64url(JSON.stringify({ alg: "EdDSA", kid: key.kid, typ: "at+jwt", ...header }));
  const p = b64url(JSON.stringify(claimsObj));
  return `${h}.${p}.${b64url(edSign(null, Buffer.from(`${h}.${p}`), key.privateKey))}`;
}

/** Shaped like the real thing (`@better-auth/oauth-provider`'s RFC 9068 token). */
function claims(patch: Partial<AccessTokenClaims> = {}): Partial<AccessTokenClaims> {
  return {
    iss: ISSUER,
    sub: "user-1",
    aud: [RESOURCE, USERINFO],
    client_id: "remy-id-example",
    azp: "remy-id-example",
    scope: "openid profile email offline_access",
    sid: "s-1",
    iat: now(),
    exp: now() + 900,
    jti: "j-1",
    ...patch,
  };
}

/** What `promise` rejected with (null when it resolved). */
async function rejection(promise: Promise<unknown>): Promise<Error | null> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return null;
}

/** The reason a token was refused; fails the test for any other outcome. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  const error = await rejection(promise);
  if (!(error instanceof AccessTokenError)) {
    throw new Error(`expected an AccessTokenError, got ${String(error)}`);
  }
  expect(error).toBeInstanceOf(RemyIdError);
  expect(error.code).toBe("access_token");
  return error.reason;
}

function jsonResponse(status: number, body: Json) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

let k1: TestKey;
let k2: TestKey;
let jwks: Jwks;
const expectations = { issuer: ISSUER, audience: RESOURCE };

beforeAll(() => {
  k1 = newKey("k1");
  k2 = newKey("k2");
  jwks = { keys: [k1.jwk] };
});

describe("verifyAccessToken", () => {
  it("accepts a good token and returns its claims", async () => {
    const c = await verifyAccessToken(sign(k1, claims()), jwks, expectations);
    expect(c).toMatchObject({ sub: "user-1", client_id: "remy-id-example", sid: "s-1" });
    expect(hasScope(c, "email")).toBe(true);
    expect(hasScope(c, "admin")).toBe(false);
    expect(hasScope(c, "")).toBe(false);
    expect(hasScope(c, "openid profile")).toBe(false);
    // aud as one string, typ in its long form
    await verifyAccessToken(sign(k1, claims({ aud: RESOURCE })), jwks, expectations);
    await verifyAccessToken(sign(k1, claims(), { typ: "application/at+jwt" }), jwks, expectations);
  });

  it("refuses another audience", async () => {
    const token = sign(k1, claims({ aud: ["api://other", USERINFO] }));
    expect(await refusal(verifyAccessToken(token, jwks, expectations))).toBe("audience");
  });

  it("refuses an expired token past the leeway, and one not valid yet", async () => {
    const expired = sign(k1, claims({ exp: now() - 61 }));
    expect(await refusal(verifyAccessToken(expired, jwks, expectations))).toBe("expired");
    await verifyAccessToken(sign(k1, claims({ exp: now() - 30 })), jwks, expectations);
    const early = sign(k1, claims({ nbf: now() + 120 }));
    expect(await refusal(verifyAccessToken(early, jwks, expectations))).toBe("not_yet_valid");
  });

  it("calls a key the JWKS lacks an unknown key, and a forged one a bad signature", async () => {
    const unknown = sign(k2, claims());
    expect(await refusal(verifyAccessToken(unknown, jwks, expectations))).toBe("unknown_key");
    const forged = sign({ ...k2, kid: "k1" }, claims());
    expect(await refusal(verifyAccessToken(forged, jwks, expectations))).toBe("signature");
  });

  it("refuses an id_token, another algorithm, another issuer and garbage", async () => {
    const idToken = sign(k1, claims(), { typ: "JWT" });
    expect(await refusal(verifyAccessToken(idToken, jwks, expectations))).toBe("type");
    const hs = sign(k1, claims(), { alg: "HS256" });
    expect(await refusal(verifyAccessToken(hs, jwks, expectations))).toBe("algorithm");
    const other = sign(k1, claims({ iss: "https://evil.example/api/auth" }));
    expect(await refusal(verifyAccessToken(other, jwks, expectations))).toBe("issuer");
    expect(await refusal(verifyAccessToken("a.b", jwks, expectations))).toBe("malformed");
    expect(await refusal(verifyAccessToken("a+b.c.d", jwks, expectations))).toBe("malformed");
    // empty sub, non-numeric iat/nbf, and non-string kid are refused
    expect(
      await refusal(verifyAccessToken(sign(k1, claims({ sub: "" })), jwks, expectations)),
    ).toBe("malformed");
    expect(
      await refusal(
        verifyAccessToken(sign(k1, { ...claims(), nbf: "9999999999" }), jwks, expectations),
      ),
    ).toBe("malformed");
    expect(
      await refusal(verifyAccessToken(sign(k1, claims(), { kid: 123 }), jwks, expectations)),
    ).toBe("malformed");
  });
});

/** A fake Remy ID: discovery and a JWKS whose keys the test changes. */
function fakeRemyId() {
  const state = { keys: [] as Array<Jwk>, jwksStatus: 200, jwksFetches: 0 };
  const fetch = async (url: string) => {
    // Remy ID serves discovery at its origin and under its issuer.
    if (
      url === `${ORIGIN}/.well-known/openid-configuration` ||
      url === `${ISSUER}/.well-known/openid-configuration`
    ) {
      return jsonResponse(200, { issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
    }
    if (url === `${ISSUER}/jwks`) {
      state.jwksFetches++;
      return jsonResponse(state.jwksStatus, { keys: state.keys.map((key) => ({ ...key })) });
    }
    return jsonResponse(404, {});
  };
  return { state, fetch };
}

describe("createAccessTokenVerifier", () => {
  it("finds the JWKS through discovery and keeps it", async () => {
    const idp = fakeRemyId();
    idp.state.keys = [k1.jwk];
    const verifier = createAccessTokenVerifier({
      issuer: ORIGIN,
      audience: RESOURCE,
      fetch: idp.fetch,
    });
    const token = sign(k1, claims());
    for (let i = 0; i < 3; i++) {
      expect((await verifier.verify(token)).sub).toBe("user-1");
    }
    expect(idp.state.jwksFetches).toBe(1);
    const wrong = sign(k1, claims({ aud: "api://other" }));
    expect(await refusal(verifier.verify(wrong))).toBe("audience");
  });

  it("fetches the JWKS again for a rotated key, but not for made-up kids within the cooldown", async () => {
    const idp = fakeRemyId();
    idp.state.keys = [k1.jwk];
    let clock = Date.now();
    const verifier = createAccessTokenVerifier({
      issuer: ISSUER,
      audience: RESOURCE,
      fetch: idp.fetch,
      now: () => clock,
    });
    await verifier.verify(sign(k1, claims()));
    idp.state.keys = [k1.jwk, k2.jwk]; // Remy ID publishes k2
    const rotated = sign(k2, claims());
    // within the cooldown: no fetch, refused
    expect(await refusal(verifier.verify(rotated))).toBe("unknown_key");
    expect(idp.state.jwksFetches).toBe(1);
    clock += 31_000;
    expect((await verifier.verify(rotated)).sub).toBe("user-1");
    expect(idp.state.jwksFetches).toBe(2);
    const madeUp = sign({ ...k2, kid: "k-unknown" }, claims());
    for (let i = 0; i < 5; i++) {
      expect(await refusal(verifier.verify(madeUp))).toBe("unknown_key");
    }
    expect(idp.state.jwksFetches).toBe(2);
  });

  it("stops trusting a revoked key once the JWKS is fetched again, and keeps the last JWKS while Remy ID is down", async () => {
    const idp = fakeRemyId();
    idp.state.keys = [k1.jwk];
    let clock = Date.now();
    const verifier = createAccessTokenVerifier({
      issuer: ISSUER,
      audience: RESOURCE,
      fetch: idp.fetch,
      now: () => clock,
    });
    const token = sign(k1, claims({ exp: now() + 3600 }));
    await verifier.verify(token);
    // Remy ID is down after the TTL: the last JWKS still verifies.
    idp.state.jwksStatus = 503;
    clock += 301_000;
    await verifier.verify(token);
    // Back up, k1 revoked: refused once the JWKS is fetched again.
    idp.state.jwksStatus = 200;
    idp.state.keys = [k2.jwk];
    clock += 31_000;
    expect(await refusal(verifier.verify(token))).toBe("unknown_key");
  });

  it("says discovery or network (not access_token) when the JWKS can't be had", async () => {
    const verifier = createAccessTokenVerifier({
      issuer: ISSUER,
      audience: RESOURCE,
      fetch: () => Promise.reject(new Error("offline")),
    });
    const error = await rejection(verifier.verify(sign(k1, claims())));
    expect(error).not.toBeInstanceOf(AccessTokenError);
    expect(error).toBeInstanceOf(RemyIdError);
    expect(error).toMatchObject({ code: "network" });
  });

  it("stops serving stale JWKS after 24 hours of outage", async () => {
    const idp = fakeRemyId();
    idp.state.keys = [k1.jwk];
    let clock = Date.now();
    const verifier = createAccessTokenVerifier({
      issuer: ISSUER,
      audience: RESOURCE,
      fetch: idp.fetch,
      now: () => clock,
    });
    const token = sign(k1, claims({ exp: now() + 200_000 }));
    await verifier.verify(token);
    idp.state.jwksStatus = 503;
    clock += 24 * 60 * 60 * 1000 + 1000;
    const error = await rejection(verifier.verify(token));
    expect(error).toBeInstanceOf(RemyIdError);
    expect(error).toMatchObject({ code: "discovery" });
  });

  it("refuses bad settings", () => {
    expect(() =>
      createAccessTokenVerifier({ issuer: "http://remy-id.example.net", audience: RESOURCE }),
    ).toThrow(RemyIdError);
    expect(() =>
      createAccessTokenVerifier({ issuer: "https://remy-id.example.net?x=1", audience: RESOURCE }),
    ).toThrow(RemyIdError);
    expect(() =>
      createAccessTokenVerifier({ issuer: "https://remy-id.example.net#frag", audience: RESOURCE }),
    ).toThrow(RemyIdError);
    expect(() =>
      createAccessTokenVerifier({ issuer: "https://remy-id.example.net", audience: "example" }),
    ).toThrow(RemyIdError);
  });
});
