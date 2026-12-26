// Real Cloudflare Worker backend for BOTH Web browsers and Mobile apps (`apps/mobile`):
//   - GET /              Web UI (OAuth 2.1 + PKCE + HttpOnly session + auto-refresh)
//   - GET /login         Starts server-side OAuth 2.1 PKCE S256 with `offline_access`
//   - GET /callback      Exchanges code server-side (no CORS), sets HttpOnly access + refresh cookies
//   - GET /logout        Clears session cookies
//   - GET /api/me        Accepts Bearer JWT (mobile/API) OR HttpOnly cookie (web, auto-refreshed)
//   - POST /api/events   Receives Remy ID Security Event Tokens (SETs, RFC 8417)
//   - GET /health        Health & configuration check
import { hasScope } from "@joeblew999/remy-id-client/verify";
import type { AccessTokenVerifier } from "@joeblew999/remy-id-client/verify";
import {
  ACCESS_COOKIE,
  PKCE_COOKIE,
  REFRESH_COOKIE,
  authenticateRequest,
  cookieAttr,
  exchangeToken,
  pkceChallenge,
  randomToken,
  readCookie,
} from "./auth";
import type { Env } from "./auth";
import { renderHomePage } from "./ui";

export type { Env } from "./auth";

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

function json(body: object, status = 200, extraHeaders?: Headers): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...CORS_HEADERS,
  });
  if (extraHeaders) {
    extraHeaders.forEach((value, key) => {
      headers.append(key, value);
    });
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export async function handleRequest(
  request: Request,
  env: Env,
  options?: { verifier?: AccessTokenVerifier; fetchImpl?: typeof fetch },
): Promise<Response> {
  const url = new URL(request.url);
  const issuer = env.REMY_ID_ISSUER.replace(/\/+$/, "");
  const clientId = env.REMY_ID_CLIENT_ID ?? "remy-id-demo-app";
  const redirectUri = `${url.origin}/callback`;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (url.pathname === "/") {
    const hasSession = Boolean(
      readCookie(request, ACCESS_COOKIE) || readCookie(request, REFRESH_COOKIE),
    );
    return renderHomePage(env, hasSession, url.searchParams.get("error"));
  }

  if (url.pathname === "/login") {
    const state = randomToken();
    const verifier = randomToken();
    const challenge = await pkceChallenge(verifier);
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid profile email offline_access",
      resource: env.REMY_ID_AUDIENCE,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    });
    const headers = new Headers({
      location: `${issuer}/oauth2/authorize?${params.toString()}`,
      "cache-control": "no-store",
    });
    headers.append(
      "set-cookie",
      `${PKCE_COOKIE}=${encodeURIComponent(`${state}.${verifier}`)}; ${cookieAttr(url.origin, 600)}`,
    );
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === "/callback") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const err = url.searchParams.get("error");
    if (err) {
      return Response.redirect(`${url.origin}/?error=${encodeURIComponent(err)}`, 302);
    }
    const saved = readCookie(request, PKCE_COOKIE);
    const [expectedState, verifier] = (saved ?? "").split(".", 2);
    if (!code || !state || !expectedState || state !== expectedState || !verifier) {
      return Response.redirect(`${url.origin}/?error=invalid_state`, 302);
    }
    const exchanged = await exchangeToken(
      issuer,
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: env.REMY_ID_AUDIENCE,
      }),
      options?.fetchImpl,
    );
    if (!exchanged.ok) {
      return Response.redirect(
        `${url.origin}/?error=${encodeURIComponent(`token_exchange_failed_${exchanged.status}`)}`,
        302,
      );
    }
    const headers = new Headers({ location: `${url.origin}/`, "cache-control": "no-store" });
    headers.append("set-cookie", `${PKCE_COOKIE}=; ${cookieAttr(url.origin, 0)}`);
    headers.append(
      "set-cookie",
      `${ACCESS_COOKIE}=${encodeURIComponent(exchanged.tokens.accessToken)}; ${cookieAttr(url.origin, 900)}`,
    );
    if (exchanged.tokens.refreshToken) {
      headers.append(
        "set-cookie",
        `${REFRESH_COOKIE}=${encodeURIComponent(exchanged.tokens.refreshToken)}; ${cookieAttr(url.origin, 60 * 60 * 24 * 30)}`,
      );
    }
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === "/logout") {
    const headers = new Headers({ location: `${url.origin}/`, "cache-control": "no-store" });
    headers.append("set-cookie", `${ACCESS_COOKIE}=; ${cookieAttr(url.origin, 0)}`);
    headers.append("set-cookie", `${REFRESH_COOKIE}=; ${cookieAttr(url.origin, 0)}`);
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === "/health") {
    return json({
      ok: true,
      service: "remy-id-worker",
      issuer,
      audience: env.REMY_ID_AUDIENCE,
    });
  }

  if (url.pathname === "/api/me") {
    const res = await authenticateRequest(request, env, options);
    if (!res.ok) {
      return json({ error: res.code, message: res.message }, res.status);
    }
    const extra = new Headers();
    if (res.auth.refreshed) {
      extra.append(
        "set-cookie",
        `${ACCESS_COOKIE}=${encodeURIComponent(res.auth.refreshed.accessToken)}; ${cookieAttr(url.origin, 900)}`,
      );
      if (res.auth.refreshed.refreshToken) {
        extra.append(
          "set-cookie",
          `${REFRESH_COOKIE}=${encodeURIComponent(res.auth.refreshed.refreshToken)}; ${cookieAttr(url.origin, 60 * 60 * 24 * 30)}`,
        );
      }
    }
    const { claims } = res.auth;
    return json(
      {
        sub: claims.sub,
        clientId: claims.client_id,
        scope: claims.scope,
        sid: claims.sid,
        canWrite: hasScope(claims, "write"),
      },
      200,
      extra,
    );
  }

  if (url.pathname === "/api/events" && request.method === "POST") {
    const ct = request.headers.get("content-type") ?? "";
    const token = (await request.text()).trim();
    if (!ct.includes("secevent+jwt") || token.split(".").length !== 3) {
      return json({ error: "invalid_security_event_token" }, 400);
    }
    return new Response(null, { status: 202 });
  }

  return json({ error: "not_found" }, 404);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
