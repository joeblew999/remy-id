// OAuth 2.1 + PKCE + Ed25519 JWT verification + Security Event Token (SET) helpers
// for a Cloudflare Worker serving both Web browsers (HttpOnly cookies + refresh) and
// Mobile apps (`apps/mobile` sending `Authorization: Bearer <jwt>`).
import { createAccessTokenVerifier } from "@joeblew999/remy-id-client/verify";
import type { AccessTokenClaims, AccessTokenVerifier } from "@joeblew999/remy-id-client/verify";

export interface Env {
  REMY_ID_ISSUER: string;
  REMY_ID_AUDIENCE: string;
  REMY_ID_CLIENT_ID?: string;
}

export const PKCE_COOKIE = "remy_pkce";
export const ACCESS_COOKIE = "remy_access";
export const REFRESH_COOKIE = "remy_refresh";

const verifiers = new Map<string, AccessTokenVerifier>();

export function getVerifier(env: Env): AccessTokenVerifier {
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

export function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function randomToken(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

export function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie") ?? "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) {
      return decodeURIComponent(rest.join("="));
    }
  }
  return null;
}

export function cookieAttr(origin: string, maxAge: number): string {
  const secure = origin.startsWith("https://") ? "; Secure" : "";
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function extractBearer(request: Request): string | null {
  const auth = request.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token.length > 0) {
      return token;
    }
  }
  return null;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken: string | null;
}

export async function exchangeToken(
  issuer: string,
  params: URLSearchParams,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; tokens: TokenResponse } | { ok: false; status: number }> {
  const res = await fetchImpl(`${issuer}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: params,
  });
  const body: unknown = await res.json().catch(() => null);
  const accessToken =
    typeof body === "object" &&
    body !== null &&
    "access_token" in body &&
    typeof body.access_token === "string"
      ? body.access_token
      : null;
  const refreshToken =
    typeof body === "object" &&
    body !== null &&
    "refresh_token" in body &&
    typeof body.refresh_token === "string"
      ? body.refresh_token
      : null;
  if (!res.ok || !accessToken) {
    return { ok: false, status: res.status };
  }
  return { ok: true, tokens: { accessToken, refreshToken } };
}

export interface AuthResult {
  claims: AccessTokenClaims;
  refreshed?: TokenResponse;
}

/**
 * Authenticates a request from either:
 * 1. Mobile / API client (`Authorization: Bearer <jwt>`), or
 * 2. Web browser (`remy_access` HttpOnly cookie, auto-refreshing via `remy_refresh` if expired).
 */
export async function authenticateRequest(
  request: Request,
  env: Env,
  options?: { verifier?: AccessTokenVerifier; fetchImpl?: typeof fetch },
): Promise<
  { ok: true; auth: AuthResult } | { ok: false; status: number; code: string; message: string }
> {
  const verifier = options?.verifier ?? getVerifier(env);
  const bearer = extractBearer(request);
  const token = bearer ?? readCookie(request, ACCESS_COOKIE);

  if (token) {
    try {
      const claims = await verifier.verify(token);
      return { ok: true, auth: { claims } };
    } catch (error) {
      // For mobile/API bearer tokens, fail immediately; for web cookies, try refresh token below.
      if (bearer) {
        const info = errorInfo(error);
        const status = info.code === "network" || info.code === "discovery" ? 503 : 401;
        return { ok: false, status, ...info };
      }
    }
  }

  // Web session auto-refresh via HttpOnly refresh token cookie.
  const refresh = readCookie(request, REFRESH_COOKIE);
  if (!refresh) {
    return {
      ok: false,
      status: 401,
      code: "missing_bearer_token",
      message: "Sign in or send Authorization: Bearer <access_token>.",
    };
  }
  const issuer = env.REMY_ID_ISSUER.replace(/\/+$/, "");
  const clientId = env.REMY_ID_CLIENT_ID ?? "remy-id-demo-app";
  const exchanged = await exchangeToken(
    issuer,
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refresh,
      resource: env.REMY_ID_AUDIENCE,
    }),
    options?.fetchImpl,
  );
  if (!exchanged.ok) {
    return { ok: false, status: 401, code: "session_expired", message: "Refresh token rejected." };
  }
  try {
    const claims = await verifier.verify(exchanged.tokens.accessToken);
    return { ok: true, auth: { claims, refreshed: exchanged.tokens } };
  } catch (error) {
    const info = errorInfo(error);
    return { ok: false, status: 401, ...info };
  }
}

export function errorInfo(error: unknown): { code: string; message: string } {
  if (typeof error === "object" && error !== null) {
    const code = "code" in error && typeof error.code === "string" ? error.code : "unauthorized";
    const message =
      "message" in error && typeof error.message === "string" ? error.message : "Unauthorized";
    return { code, message };
  }
  return { code: "unauthorized", message: "Unauthorized" };
}
