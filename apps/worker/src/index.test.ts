import { describe, expect, it } from "bun:test";
import { createAccessTokenVerifier } from "@joeblew999/remy-id-client/verify";
import { handleRequest } from "./index";

const ISSUER = "https://remy-id.example/api/auth";
const AUDIENCE = "api://my-app";
const ENV = { REMY_ID_ISSUER: ISSUER, REMY_ID_AUDIENCE: AUDIENCE };

interface JwtPayload {
  iss?: string;
  sub?: string;
  aud?: string;
  client_id?: string;
  scope?: string;
  sid?: string;
  iat?: number;
  exp?: number;
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return "href" in input ? input.href : input.url;
}

async function makeSignedJwt(payload: JwtPayload) {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const kid = "test-key-1";
  const header = b64url(
    new TextEncoder().encode(JSON.stringify({ alg: "EdDSA", typ: "at+jwt", kid })),
  );
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "Ed25519",
      pair.privateKey,
      new TextEncoder().encode(`${header}.${body}`),
    ),
  );
  const token = `${header}.${body}.${b64url(sig)}`;

  const mockFetch = async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
    }
    if (url.endsWith("/jwks")) {
      return Response.json({ keys: [{ ...jwk, kid, use: "sig", alg: "EdDSA" }] });
    }
    return new Response("not found", { status: 404 });
  };

  const verifier = createAccessTokenVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    fetch: mockFetch,
  });
  return { token, verifier };
}

describe("apps/worker Cloudflare Worker", () => {
  it("answers 200 on /health, serves HTML on /, and starts server-side PKCE on /login", async () => {
    const health = await handleRequest(new Request("https://api.example/health"), ENV);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      service: "remy-id-worker",
      issuer: ISSUER,
      audience: AUDIENCE,
    });

    const page = await handleRequest(new Request("https://api.example/"), ENV);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Sign in with Remy ID");

    const login = await handleRequest(new Request("https://api.example/login"), ENV);
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toContain(`${ISSUER}/oauth2/authorize?`);
    expect(login.headers.get("set-cookie")).toContain("remy_pkce=");
  });

  it("rejects missing and forged bearer tokens with 401", async () => {
    const missing = await handleRequest(new Request("https://api.example/api/me"), ENV);
    expect(missing.status).toBe(401);

    const { verifier } = await makeSignedJwt({ sub: "u1" });
    const forged = await handleRequest(
      new Request("https://api.example/api/me", {
        headers: { Authorization: "Bearer not.a.jwt" },
      }),
      ENV,
      { verifier },
    );
    expect(forged.status).toBe(401);
  });

  it("verifies a valid Ed25519 Remy ID JWT and returns claims on /api/me", async () => {
    const now = Math.floor(Date.now() / 1000);
    const { token, verifier } = await makeSignedJwt({
      iss: ISSUER,
      sub: "user_123",
      aud: AUDIENCE,
      client_id: "my-app-native",
      scope: "openid write",
      sid: "sess_abc",
      iat: now,
      exp: now + 900,
    });
    const res = await handleRequest(
      new Request("https://api.example/api/me", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      ENV,
      { verifier },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      sub: "user_123",
      clientId: "my-app-native",
      scope: "openid write",
      sid: "sess_abc",
      canWrite: true,
    });
  });
});
