// Real Cloudflare Worker API protected by Remy ID Ed25519 JWT access tokens.
// Verifies bearer tokens locally against Remy ID's JWKS (WebCrypto Ed25519, zero per-request
// calls to Remy ID) using `@joeblew999/remy-id-client/verify`.
import { createAccessTokenVerifier, hasScope } from "@joeblew999/remy-id-client/verify";
import type { AccessTokenVerifier } from "@joeblew999/remy-id-client/verify";

export interface Env {
  REMY_ID_ISSUER: string;
  REMY_ID_AUDIENCE: string;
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

export async function handleRequest(
  request: Request,
  env: Env,
  options?: { verifier?: AccessTokenVerifier },
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (url.pathname === "/health") {
    return json({ ok: true, service: "remy-id-worker-api" });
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
