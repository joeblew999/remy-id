// Real Cloudflare Worker API + Live OAuth 2.1 PKCE demo page protected by Remy ID.
// Verifies Ed25519 JWT access tokens locally against Remy ID's JWKS (zero per-request
// calls to Remy ID) using `@joeblew999/remy-id-client/verify`.
import { createAccessTokenVerifier, hasScope } from "@joeblew999/remy-id-client/verify";
import type { AccessTokenVerifier } from "@joeblew999/remy-id-client/verify";

export interface Env {
  REMY_ID_ISSUER: string;
  REMY_ID_AUDIENCE: string;
  REMY_ID_CLIENT_ID?: string;
}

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

function bearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.toLowerCase().startsWith("bearer ")) {
    return null;
  }
  const token = auth.slice(7).trim();
  return token.length > 0 ? token : null;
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

function demoPage(env: Env, origin: string): Response {
  const issuer = env.REMY_ID_ISSUER.replace(/\/+$/, "");
  const clientId = env.REMY_ID_CLIENT_ID ?? "remy-id-demo-app";
  const audience = env.REMY_ID_AUDIENCE;
  const redirectUri = `${origin}/callback`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Remy ID Protected API — Live Demo</title>
  <style>
    body { font: 16px/1.5 system-ui, sans-serif; max-width: 680px; margin: 2.5rem auto; padding: 0 1.25rem; color: #111; }
    h1 { font-size: 1.5rem; margin-bottom: 0.25rem; }
    p.sub { color: #555; margin-top: 0; }
    .row { display: flex; gap: 0.75rem; flex-wrap: wrap; margin: 1.25rem 0; }
    button { padding: 0.65rem 1.1rem; border-radius: 8px; border: 1px solid #222; background: #111; color: #fff; font: inherit; cursor: pointer; }
    button.sec { background: #fff; color: #111; }
    pre { background: #f5f5f5; padding: 1rem; border-radius: 8px; overflow-x: auto; font-size: 13px; }
    code { font-family: ui-monospace, monospace; }
  </style>
</head>
<body>
  <h1>Remy ID Protected API</h1>
  <p class="sub">Real Cloudflare Worker verifying Ed25519 JWT access tokens locally via <code>@joeblew999/remy-id-client/verify</code>.</p>
  <p><strong>Issuer:</strong> <code>${issuer}</code><br/><strong>Audience:</strong> <code>${audience}</code></p>
  <div class="row">
    <button id="signin">Sign in with Remy ID</button>
    <button id="call" class="sec">Call GET /api/me</button>
    <button id="signout" class="sec">Clear token</button>
  </div>
  <pre id="out">Not signed in yet. Click "Sign in with Remy ID" or "Call GET /api/me" (returns 401).</pre>
  <script type="module">
    const ISSUER = ${JSON.stringify(issuer)};
    const CLIENT_ID = ${JSON.stringify(clientId)};
    const AUDIENCE = ${JSON.stringify(audience)};
    const REDIRECT_URI = ${JSON.stringify(redirectUri)};
    const out = document.getElementById("out");

    const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
    const randomStr = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

    async function callMe() {
      const token = sessionStorage.getItem("remy_access_token");
      const headers = token ? { Authorization: "Bearer " + token } : {};
      const res = await fetch("/api/me", { headers });
      const data = await res.json();
      out.textContent = "GET /api/me -> HTTP " + res.status + "\\n\\n" + JSON.stringify(data, null, 2);
    }

    document.getElementById("signin").onclick = async () => {
      const verifier = randomStr();
      const state = randomStr();
      const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
      sessionStorage.setItem("pkce_verifier", verifier);
      sessionStorage.setItem("pkce_state", state);
      const params = new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: "code",
        scope: "openid profile email",
        resource: AUDIENCE,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
      });
      location.href = ISSUER + "/oauth2/authorize?" + params.toString();
    };

    document.getElementById("call").onclick = () => void callMe();
    document.getElementById("signout").onclick = () => {
      sessionStorage.removeItem("remy_access_token");
      out.textContent = "Cleared access token.";
    };

    const url = new URL(location.href);
    if (url.pathname === "/callback" && url.searchParams.has("code")) {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const expected = sessionStorage.getItem("pkce_state");
      const verifier = sessionStorage.getItem("pkce_verifier");
      if (!state || state !== expected || !verifier) {
        out.textContent = "State mismatch or missing PKCE verifier.";
      } else {
        out.textContent = "Exchanging authorization code for Ed25519 JWT access token...";
        const res = await fetch(ISSUER + "/oauth2/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: CLIENT_ID,
            code,
            redirect_uri: REDIRECT_URI,
            code_verifier: verifier,
            resource: AUDIENCE,
          }),
        });
        const tokens = await res.json();
        if (tokens.access_token) {
          sessionStorage.setItem("remy_access_token", tokens.access_token);
          history.replaceState({}, "", "/");
          await callMe();
        } else {
          out.textContent = "Token exchange failed:\\n" + JSON.stringify(tokens, null, 2);
        }
      }
    }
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
  options?: { verifier?: AccessTokenVerifier },
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (url.pathname === "/" || url.pathname === "/callback") {
    return demoPage(env, url.origin);
  }

  if (url.pathname === "/health") {
    return json({
      ok: true,
      service: "remy-id-protected-api",
      issuer: env.REMY_ID_ISSUER,
      audience: env.REMY_ID_AUDIENCE,
    });
  }

  if (url.pathname === "/api/me") {
    const token = bearerToken(request);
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
