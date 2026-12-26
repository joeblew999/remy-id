import { describe, expect, it } from "bun:test";
import { oc, type } from "@orpc/contract";
import { implement } from "@orpc/server";
import { createRemyRpcClient } from "./rpc.js";
import type { AccessTokenClaims, AccessTokenVerifier } from "./verify.js";
import { createRemyAuth, requireUser } from "./void.js";
import type { RemyRpcContext } from "./void.js";

const ISSUER = "https://remy-id.example/api/auth";
const AUDIENCE = "api://test-app";
const CLIENT_ID = "test-app-client";

function fakeVerifier(tokens: Record<string, AccessTokenClaims>): AccessTokenVerifier {
  return {
    async verify(token: string) {
      const claims = tokens[token];
      if (!claims) {
        throw new Error("invalid_token");
      }
      return claims;
    },
  };
}

const VALID_CLAIMS: AccessTokenClaims = {
  iss: ISSUER,
  sub: "user_123",
  aud: AUDIENCE,
  exp: Math.floor(Date.now() / 1000) + 900,
  client_id: CLIENT_ID,
  scope: "openid profile email write",
  sid: "sess_abc",
};

const testContract = {
  me: oc.output(type<{ sub: string; clientId: string; canWrite: boolean }>()),
};

const os = implement(testContract).$context<RemyRpcContext>();
const testRouter = os.router({
  me: os.me.handler(({ context }) => {
    const user = requireUser(context);
    return { sub: user.sub, clientId: user.clientId, canWrite: user.hasScope("write") };
  }),
});

describe("createRemyAuth + createRemyRpcClient", () => {
  it("runs /auth/login -> /auth/callback -> /auth/logout with PKCE and HttpOnly cookies", async () => {
    let revokedToken: string | null = null;
    const auth = createRemyAuth({
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      verifier: fakeVerifier({ fresh_access: VALID_CLAIMS }),
      fetchImpl: async (url, init) => {
        if (url.endsWith("/oauth2/token")) {
          return Response.json({
            access_token: "fresh_access",
            refresh_token: "fresh_refresh",
          });
        }
        if (url.endsWith("/oauth2/revoke")) {
          const body = new URLSearchParams(String(init?.body ?? ""));
          revokedToken = body.get("token");
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
    });

    const loginRes = await auth.handleAuth(
      new Request(
        "https://app.example/auth/login?provider=google&prompt=login&returnTo=%2F%3Ftab%3Ddevice",
      ),
    );
    expect(loginRes?.status).toBe(302);
    const location = new URL(loginRes!.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${ISSUER}/oauth2/authorize`);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("scope")).toContain("offline_access");
    expect(location.searchParams.get("idp_hint")).toBe("google");
    expect(location.searchParams.get("prompt")).toBe("login");
    const pkceCookie = loginRes?.headers.get("set-cookie")?.split(";")[0] ?? "";
    const state = location.searchParams.get("state") ?? "";

    const cbRes = await auth.handleAuth(
      new Request(`https://app.example/auth/callback?code=abc&state=${state}`, {
        headers: { cookie: pkceCookie },
      }),
    );
    expect(cbRes?.status).toBe(302);
    expect(cbRes?.headers.get("location")).toBe("https://app.example/?tab=device");
    const cookies = cbRes!.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith("remy_access=fresh_access;"))).toBe(true);
    expect(cookies.some((c) => c.startsWith("remy_refresh=fresh_refresh;"))).toBe(true);

    const outRes = await auth.handleAuth(
      new Request("https://app.example/auth/logout", {
        headers: { cookie: "remy_refresh=fresh_refresh" },
      }),
    );
    expect(outRes?.status).toBe(302);
    expect(revokedToken ?? "").toBe("fresh_refresh");
  });

  it("serves typed oRPC over Bearer (with 401 auto-refresh) and Web HttpOnly cookie auto-refresh", async () => {
    const auth = createRemyAuth({
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      verifier: fakeVerifier({ valid_jwt: VALID_CLAIMS, rotated_jwt: VALID_CLAIMS }),
      fetchImpl: async () =>
        Response.json({
          access_token: "rotated_jwt",
          refresh_token: "rotated_refresh",
        }),
    });
    const serveRpc = auth.rpcHandler(testRouter);

    // 1. Mobile client: stale token -> 401 -> forceRefresh -> succeeds
    let calls = 0;
    const mobileRpc = createRemyRpcClient<typeof testContract>({
      origin: "https://app.example",
      auth: {
        async accessToken(opts) {
          calls += 1;
          return opts?.forceRefresh ? "valid_jwt" : "expired_jwt";
        },
      },
      fetch: (url, init) => serveRpc(new Request(url, init)),
    });
    const me = await mobileRpc.me();
    expect(me).toEqual({ sub: "user_123", clientId: CLIENT_ID, canWrite: true });
    expect(calls).toBe(2);

    // 2. Web client: expired access cookie + valid refresh cookie -> auto-rotates & sets cookies
    let rotatedSetCookies: Array<string> = [];
    const webRpc = createRemyRpcClient<typeof testContract>({
      origin: "https://app.example",
      headers: { cookie: "remy_access=expired; remy_refresh=still_good" },
      fetch: async (url, init) => {
        const res = await serveRpc(new Request(url, init));
        rotatedSetCookies = res.headers.getSetCookie();
        return res;
      },
    });
    const webMe = await webRpc.me();
    expect(webMe.sub).toBe("user_123");
    expect(rotatedSetCookies.some((c) => c.startsWith("remy_access=rotated_jwt;"))).toBe(true);
    expect(rotatedSetCookies.some((c) => c.startsWith("remy_refresh=rotated_refresh;"))).toBe(true);

    // 3. Unauthenticated -> rejected with UNAUTHORIZED
    const anonRpc = createRemyRpcClient<typeof testContract>({
      origin: "https://app.example",
      fetch: (url, init) => serveRpc(new Request(url, init)),
    });
    await expect(anonRpc.me()).rejects.toThrow(/Sign in/);
  });

  it("verifies POST /auth/events SET signatures, rejects forged SETs, and enforces isRevoked", async () => {
    const revokedSubs = new Set<string>();
    const verifiedClaims = {
      iss: ISSUER,
      aud: CLIENT_ID,
      jti: "evt_1",
      iat: 1_700_000_000,
      sub_id: { format: "iss_sub", iss: ISSUER, sub: "user_123" },
      events: {
        "https://schemas.openid.net/secevent/risc/event-type/account-disabled": {},
      },
    };
    const auth = createRemyAuth({
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      verifier: {
        ...fakeVerifier({ valid_jwt: VALID_CLAIMS }),
        async verifySecurityEvent(token) {
          if (token === "valid.set.sig") {
            return verifiedClaims;
          }
          throw new Error("bad signature");
        },
      },
      onSecurityEvent: (event) => {
        if (event.sub && event.types.some((t) => t.endsWith("/account-disabled"))) {
          revokedSubs.add(event.sub);
        }
      },
      isRevoked: ({ sub }) => revokedSubs.has(sub),
    });

    const bad = await auth.handleAuth(
      new Request("https://app.example/auth/events", { method: "POST", body: "not-a-jwt" }),
    );
    expect(bad?.status).toBe(400);

    const forged = await auth.handleAuth(
      new Request("https://app.example/auth/events", {
        method: "POST",
        headers: { "content-type": "application/secevent+jwt" },
        body: "forged.set.sig",
      }),
    );
    expect(forged?.status).toBe(401);
    expect(revokedSubs.has("user_123")).toBe(false);

    const ok = await auth.handleAuth(
      new Request("https://app.example/auth/events", {
        method: "POST",
        headers: { "content-type": "application/secevent+jwt" },
        body: "valid.set.sig",
      }),
    );
    expect(ok?.status).toBe(202);
    expect(revokedSubs.has("user_123")).toBe(true);

    // Revoked user is immediately rejected and Web cookies are cleared
    const res = await auth.authenticate(
      new Request("https://app.example/api/rpc/me", {
        headers: { cookie: "remy_access=valid_jwt" },
      }),
    );
    expect(res.user).toBeNull();
    expect(res.setCookies.some((c) => c.startsWith("remy_access=;"))).toBe(true);
    expect(res.setCookies.some((c) => c.startsWith("remy_profile=;"))).toBe(true);
  });

  it("extracts email and name from id_token into HttpOnly remy_profile cookie on Web", async () => {
    const idPayload = btoa(
      JSON.stringify({ sub: "user_123", email: "ada@example.com", name: "Ada Lovelace" }),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    const auth = createRemyAuth({
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      verifier: fakeVerifier({ fresh_access: VALID_CLAIMS }),
      fetchImpl: async () =>
        Response.json({
          access_token: "fresh_access",
          refresh_token: "fresh_refresh",
          id_token: `hdr.${idPayload}.sig`,
        }),
    });

    const loginRes = await auth.handleAuth(new Request("https://app.example/auth/login"));
    const location = new URL(loginRes!.headers.get("location")!);
    const pkceCookie = loginRes?.headers.get("set-cookie")?.split(";")[0] ?? "";
    const cbRes = await auth.handleAuth(
      new Request(
        `https://app.example/auth/callback?code=abc&state=${location.searchParams.get("state")}`,
        { headers: { cookie: pkceCookie } },
      ),
    );
    const cookieHeader = cbRes!.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .filter((c) => !c.startsWith("remy_pkce="))
      .join("; ");

    const { user } = await auth.authenticate(
      new Request("https://app.example/api/rpc/me", { headers: { cookie: cookieHeader } }),
    );
    expect(user?.sub).toBe("user_123");
    expect(user?.email).toBe("ada@example.com");
    expect(user?.name).toBe("Ada Lovelace");
  });
});
