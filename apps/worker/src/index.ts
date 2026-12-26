// Real Cloudflare Worker (Web + API) integrated with Remy ID:
//   - GET /          Web UI with server-side OAuth 2.1 + PKCE sign-in and /api/me test
//   - GET /login     Generates PKCE S256 verifier + state in an HttpOnly cookie and redirects to Remy ID
//   - GET /callback  Exchanges the authorization code SERVER-SIDE (zero browser CORS), sets HttpOnly cookie
//   - GET /logout    Clears session cookie
//   - GET /api/me    Verifies Ed25519 JWT (Bearer token from apps/mobile OR HttpOnly cookie from web)
//                    locally against Remy ID's JWKS via `@joeblew999/remy-id-client/verify`
//   - GET /health    Health and config check
import { createAccessTokenVerifier, hasScope } from "@joeblew999/remy-id-client/verify";
import type { AccessTokenVerifier } from "@joeblew999/remy-id-client/verify";

export interface Env {
  REMY_ID_ISSUER: string;
  REMY_ID_AUDIENCE: string;
  REMY_ID_CLIENT_ID?: string;
}

const PKCE_COOKIE = "remy_pkce";
const TOKEN_COOKIE = "remy_token";
const verifiers = new Map<string, AccessTokenVerifier>();

function getVerifier(env: Env): AccessTokenVerifier {
  const key = `${env.REMY_ID_ISSUER}|${env.REMY_ID_AUDIENCE}`;
  let verifier = verifiers.get(key);
  if (!verifier) {
    verifier = createAccessTokenVerifier({
      issuer: env.REMY_ID_ISSUER,
      audience: env.REMY_ID_AUDIENCE,
    });
    verifiers.set(key, verifier);
  }
  return verifier;
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-allow-methods": "GET, OPTIONS",
};

function json(body: object, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function randomToken(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) {
      return decodeURIComponent(rest.join("="));
    }
  }
  return null;
}

function cookieAttr(origin: string, maxAge: number): string {
  const secure = origin.startsWith("https://") ? "; Secure" : "";
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function bearerOrCookieToken(request: Request): string | null {
  const auth = request.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token.length > 0) {
      return token;
    }
  }
  return readCookie(request, TOKEN_COOKIE);
}

function errorInfo(error: unknown): { code: string; message: string } {
  if (typeof error === "object" && error !== null) {
    const code = "code" in error && typeof error.code === "string" ? error.code : "unauthorized";
    const message =
      "message" in error && typeof error.message === "string" ? error.message : "Unauthorized";
    return { code, message };
  }
  return { code: "unauthorized", message: "Unauthorized" };
}

function homePage(env: Env, hasToken: boolean, notice: string | null): Response {
  const issuer = env.REMY_ID_ISSUER.replace(/\/+$/, "");
  const audience = env.REMY_ID_AUDIENCE;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Remy ID Worker — Live Web + API</title>
  <style>
    body { font: 16px/1.5 system-ui, sans-serif; max-width: 680px; margin: 2.5rem auto; padding: 0 1.25rem; color: #111; }
    h1 { font-size: 1.5rem; margin-bottom: 0.25rem; }
    p.sub { color: #555; margin-top: 0; }
    .row { display: flex; gap: 0.75rem; flex-wrap: wrap; margin: 1.25rem 0; }
    a.btn, button { padding: 0.65rem 1.1rem; border-radius: 8px; border: 1px solid #222; background: #111; color: #fff; font: inherit; text-decoration: none; cursor: pointer; }
    a.sec, button.sec { background: #fff; color: #111; }
    pre { background: #f5f5f5; padding: 1rem; border-radius: 8px; overflow-x: auto; font-size: 13px; }
    code { font-family: ui-monospace, monospace; }
  </style>
</head>
<body>
  <h1>Remy ID Worker</h1>
  <p class="sub">Real Cloudflare Worker verifying Remy ID Ed25519 JWTs locally via <code>@joeblew999/remy-id-client/verify</code>.</p>
  <p><strong>Issuer:</strong> <code>${issuer}</code><br/><strong>Audience:</strong> <code>${audience}</code></p>
  <div class="row">
    <a class="btn" href="/login">Sign in with Remy ID</a>
    <button id="call" class="sec">Call GET /api/me</button>
    <a class="btn sec" href="/logout">Sign out</a>
  </div>
  <pre id="out">${notice ? notice.replaceAll("<", "&lt;") : hasToken ? "Signed in — loading /api/me..." : 'Not signed in yet. Click "Sign in with Remy ID" or "Call GET /api/me" (returns 401).'}</pre>
  <script type="module">
    const out = document.getElementById("out");
    async function callMe() {
      const res = await fetch("/api/me");
      const data = await res.json();
      out.textContent = "GET /api/me -> HTTP " + res.status + "\\n\\n" + JSON.stringify(data, null, 2);
    }
    document.getElementById("call").onclick = () => void callMe();
    if (${JSON.stringify(hasToken && !notice)}) { void callMe(); }
  </script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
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
    return homePage(env, Boolean(readCookie(request, TOKEN_COOKIE)), url.searchParams.get("error"));
  }

  if (url.pathname === "/login") {
    const state = randomToken();
    const verifier = randomToken();
    const challenge = await pkceChallenge(verifier);
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid profile email",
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
    const tokenRes = await (options?.fetchImpl ?? fetch)(`${issuer}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource: env.REMY_ID_AUDIENCE,
      }),
    });
    const body: unknown = await tokenRes.json().catch(() => null);
    const accessToken =
      typeof body === "object" &&
      body !== null &&
      "access_token" in body &&
      typeof body.access_token === "string"
        ? body.access_token
        : null;
    if (!tokenRes.ok || !accessToken) {
      return Response.redirect(
        `${url.origin}/?error=${encodeURIComponent(`token_exchange_failed_${tokenRes.status}`)}`,
        302,
      );
    }
    const headers = new Headers({ location: `${url.origin}/`, "cache-control": "no-store" });
    headers.append("set-cookie", `${PKCE_COOKIE}=; ${cookieAttr(url.origin, 0)}`);
    headers.append(
      "set-cookie",
      `${TOKEN_COOKIE}=${encodeURIComponent(accessToken)}; ${cookieAttr(url.origin, 900)}`,
    );
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === "/logout") {
    const headers = new Headers({ location: `${url.origin}/`, "cache-control": "no-store" });
    headers.append("set-cookie", `${TOKEN_COOKIE}=; ${cookieAttr(url.origin, 0)}`);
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
    const token = bearerOrCookieToken(request);
    if (!token) {
      return json({ error: "missing_bearer_token" }, 401);
    }
    const verifier = options?.verifier ?? getVerifier(env);
    try {
      const claims = await verifier.verify(token);
      return json({
        sub: claims.sub,
        clientId: claims.client_id,
        scope: claims.scope,
        sid: claims.sid,
        canWrite: hasScope(claims, "write"),
      });
    } catch (error) {
      const { code, message } = errorInfo(error);
      const status = code === "network" || code === "discovery" ? 503 : 401;
      return json({ error: code, message }, status);
    }
  }

  return json({ error: "not_found" }, 404);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
