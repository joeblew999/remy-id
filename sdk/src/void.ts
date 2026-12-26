/**
 * Opinionated Void + oRPC server integration for Remy ID.
 *
 * One auth engine for every Remy app backend (Void on Cloudflare Workers):
 *   - `auth.handleAuth(request)` — `/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/events`
 *   - `auth.rpcHandler(router)` — serves your oRPC router at `/api/rpc` for BOTH Web (HttpOnly
 *     cookie + automatic refresh-token rotation) and Mobile (`Authorization: Bearer <jwt>`).
 *   - `requireUser(context)` — returns the authenticated `RemyUser` or throws `ORPCError("UNAUTHORIZED")`.
 */
import { ORPCError } from "@orpc/server";
import type { Router } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { createAccessTokenVerifier, hasScope } from "./verify.js";
import type { AccessTokenClaims, AccessTokenVerifier } from "./verify.js";

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Parsed Security Event Token (RFC 8417 / OpenID RISC) delivered to `POST /auth/events`. */
export interface SecurityEvent {
  token: string;
  /** Event URIs from the `events` claim (e.g. `.../account-disabled`, `.../account-enabled`). */
  types: Array<string>;
  /** The affected Remy ID user `sub`, extracted from `sub_id` / `events[*].subject` / `sub`. */
  sub: string | null;
  jti: string | null;
  iat: number | null;
}

export interface RemyAuthConfig {
  /** Remy ID issuer URL (e.g. `https://remy-id.ubuntusoftware.net/api/auth`). */
  issuer: string;
  /** This app's registered resource URI (e.g. `api://my-app`). */
  audience: string;
  /** This app's registered OAuth client ID. */
  clientId: string;
  /** OAuth scopes requested on `/auth/login`. Default: `"openid profile email offline_access"`. */
  scopes?: string;
  /** Path prefix for auth routes. Default: `"/auth"`. */
  authPrefix?: string;
  /** Path prefix for oRPC routes. Default: `"/api/rpc"`. */
  rpcPrefix?: string;
  /** Cookie name prefix. Default: `"remy"`. */
  cookiePrefix?: string;
  /** Allowed CORS origin for mobile/cross-origin oRPC calls. Default: `"*"`. */
  corsOrigin?: string;
  /** Hook called when a Security Event Token arrives at `POST /auth/events`. */
  onSecurityEvent?: (event: SecurityEvent) => void | Promise<void>;
  /**
   * Optional revocation check called after JWT verification (e.g. querying D1 for `account-disabled`
   * / `account-purged` events recorded by `onSecurityEvent`). Returning `true` rejects the request
   * immediately and clears Web session cookies.
   */
  isRevoked?: (user: { sub: string; sid: string | null }) => boolean | Promise<boolean>;
  /** Tests: inject a custom verifier or fetch implementation. */
  verifier?: AccessTokenVerifier;
  fetchImpl?: FetchFn;
}

/** The authenticated Remy ID caller injected into oRPC procedure context. */
export interface RemyUser {
  /** Stable Remy ID user identifier. Key all per-user database rows by `sub`, never email. */
  sub: string;
  email: string | null;
  name: string | null;
  clientId: string;
  scope: string;
  sid: string | null;
  claims: AccessTokenClaims;
  hasScope(scope: string): boolean;
}

/** Base oRPC context supplied by `auth.rpcHandler(router)`. */
export interface RemyRpcContext {
  request: Request;
  user: RemyUser | null;
}

export interface AuthenticateResult {
  user: RemyUser | null;
  setCookies: Array<string>;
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

function extractBearer(request: Request): string | null {
  const auth = request.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token.length > 0) {
      return token;
    }
  }
  return null;
}

interface TokenResponse {
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
}

interface StoredProfile {
  sub: string;
  email: string | null;
  name: string | null;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectField(obj: object | null, key: string): object | null {
  if (!obj) {
    return null;
  }
  const value: unknown = Object.entries(obj).find(([k]) => k === key)?.[1];
  return isObject(value) ? value : null;
}

function numberField(obj: object | null, key: string): number | null {
  if (!obj) {
    return null;
  }
  const value: unknown = Object.entries(obj).find(([k]) => k === key)?.[1];
  return typeof value === "number" ? value : null;
}

function decodeJwtPayload(jwt: string): object | null {
  const parts = jwt.split(".");
  const segment = parts[1];
  if (parts.length !== 3 || !segment) {
    return null;
  }
  try {
    const padded = segment.replaceAll("-", "+").replaceAll("_", "/");
    const json = atob(padded.padEnd(padded.length + ((4 - (padded.length % 4)) % 4), "="));
    const parsed: unknown = JSON.parse(json);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stringField(obj: object | null, key: string): string | null {
  if (!obj) {
    return null;
  }
  const value: unknown = Object.entries(obj).find(([k]) => k === key)?.[1];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function extractProfile(idToken: string | null): StoredProfile | null {
  if (!idToken) {
    return null;
  }
  const payload = decodeJwtPayload(idToken);
  const sub = stringField(payload, "sub");
  if (!sub) {
    return null;
  }
  return {
    sub,
    email: stringField(payload, "email"),
    name: stringField(payload, "name"),
  };
}

function parseProfileCookie(raw: string | null): StoredProfile | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) {
      return null;
    }
    const sub = stringField(parsed, "sub");
    if (!sub) {
      return null;
    }
    return {
      sub,
      email: stringField(parsed, "email"),
      name: stringField(parsed, "name"),
    };
  } catch {
    return null;
  }
}

function extractSetSub(payload: object | null): string | null {
  if (!payload) {
    return null;
  }
  const direct = stringField(payload, "sub");
  if (direct) {
    return direct;
  }
  const subId = objectField(payload, "sub_id");
  const fromSubId = stringField(subId, "sub");
  if (fromSubId) {
    return fromSubId;
  }
  const events = objectField(payload, "events");
  if (events) {
    for (const [, detail] of Object.entries(events)) {
      if (isObject(detail)) {
        const fromEvent = stringField(objectField(detail, "subject"), "sub");
        if (fromEvent) {
          return fromEvent;
        }
      }
    }
  }
  return null;
}

function parseVerifiedSecurityEvent(token: string, payload: object): SecurityEvent {
  const events = objectField(payload, "events");
  const types = events ? Object.keys(events) : [];
  return {
    token,
    types,
    sub: extractSetSub(payload),
    jti: stringField(payload, "jti"),
    iat: numberField(payload, "iat"),
  };
}

async function exchangeToken(
  issuer: string,
  params: URLSearchParams,
  fetchImpl: FetchFn,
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
  const idToken =
    typeof body === "object" &&
    body !== null &&
    "id_token" in body &&
    typeof body.id_token === "string"
      ? body.id_token
      : null;
  if (!res.ok || !accessToken) {
    return { ok: false, status: res.status };
  }
  return { ok: true, tokens: { accessToken, refreshToken, idToken } };
}

function toRemyUser(claims: AccessTokenClaims, profile: StoredProfile | null): RemyUser {
  const matchedProfile = profile && profile.sub === claims.sub ? profile : null;
  const claimEmail =
    typeof claims.email === "string" && claims.email.length > 0 ? claims.email : null;
  const claimName = typeof claims.name === "string" && claims.name.length > 0 ? claims.name : null;
  return {
    sub: claims.sub,
    email: matchedProfile?.email ?? claimEmail,
    name: matchedProfile?.name ?? claimName,
    clientId: claims.client_id,
    scope: claims.scope ?? "",
    sid: claims.sid ?? null,
    claims,
    hasScope: (scope: string) => hasScope(claims, scope),
  };
}

/**
 * Throws `ORPCError("UNAUTHORIZED")` when the request has no valid Remy ID session or bearer token.
 * Use at the top of any protected oRPC procedure or inside your router's middleware.
 */
export function requireUser(context: { user: RemyUser | null }): RemyUser {
  if (!context.user) {
    throw new ORPCError("UNAUTHORIZED", {
      message: "Sign in or send Authorization: Bearer <access_token>.",
    });
  }
  return context.user;
}

export interface RemyAuth {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
  readonly authPrefix: string;
  readonly rpcPrefix: string;
  /** True when the request carries a Remy ID web session cookie (fast check for SSR/UI). */
  hasSessionCookie(request: Request): boolean;
  /** Authenticates either a Mobile Bearer JWT or a Web HttpOnly cookie (auto-refreshing if needed). */
  authenticate(request: Request): Promise<AuthenticateResult>;
  /**
   * Handles `/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/events`, and `/auth/health`.
   * Returns `null` for paths outside `authPrefix`.
   */
  handleAuth(request: Request): Promise<Response | null>;
  /**
   * Serves an oRPC router at `rpcPrefix` (default `/api/rpc`), authenticating every call (Bearer
   * or Cookie + auto-refresh) and passing `{ request, user }` as oRPC context.
   */
  rpcHandler(router: Router<RemyRpcContext>): (request: Request) => Promise<Response>;
}

const verifiers = new Map<string, AccessTokenVerifier>();

function getOrCreateVerifier(issuer: string, audience: string): AccessTokenVerifier {
  const key = `${issuer}|${audience}`;
  let verifier = verifiers.get(key);
  if (!verifier) {
    verifier = createAccessTokenVerifier({ issuer, audience });
    verifiers.set(key, verifier);
  }
  return verifier;
}

export function createRemyAuth(config: RemyAuthConfig): RemyAuth {
  const issuer = config.issuer.replace(/\/+$/, "");
  const audience = config.audience;
  const clientId = config.clientId;
  const scopes = config.scopes ?? "openid profile email offline_access";
  const authPrefix = (config.authPrefix ?? "/auth").replace(/\/+$/, "");
  const rawRpcPrefix = (config.rpcPrefix ?? "/api/rpc").replace(/\/+$/, "");
  const rpcPrefix: `/${string}` = `/${rawRpcPrefix.replace(/^\/+/, "")}`;
  const prefix = config.cookiePrefix ?? "remy";
  const PKCE_COOKIE = `${prefix}_pkce`;
  const ACCESS_COOKIE = `${prefix}_access`;
  const REFRESH_COOKIE = `${prefix}_refresh`;
  const PROFILE_COOKIE = `${prefix}_profile`;
  const corsOrigin = config.corsOrigin ?? "*";
  const fetchImpl: FetchFn = config.fetchImpl ?? ((url, init) => fetch(url, init));
  const verifier = config.verifier ?? getOrCreateVerifier(issuer, audience);

  const corsHeaders: Record<string, string> = {
    "access-control-allow-origin": corsOrigin,
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  };

  function clearSessionCookies(origin: string): Array<string> {
    return [
      `${ACCESS_COOKIE}=; ${cookieAttr(origin, 0)}`,
      `${REFRESH_COOKIE}=; ${cookieAttr(origin, 0)}`,
      `${PROFILE_COOKIE}=; ${cookieAttr(origin, 0)}`,
    ];
  }

  function tokenCookies(origin: string, tokens: TokenResponse): Array<string> {
    const out = [
      `${ACCESS_COOKIE}=${encodeURIComponent(tokens.accessToken)}; ${cookieAttr(origin, 900)}`,
    ];
    if (tokens.refreshToken) {
      out.push(
        `${REFRESH_COOKIE}=${encodeURIComponent(tokens.refreshToken)}; ${cookieAttr(origin, 60 * 60 * 24 * 30)}`,
      );
    }
    const profile = extractProfile(tokens.idToken);
    if (profile) {
      out.push(
        `${PROFILE_COOKIE}=${encodeURIComponent(JSON.stringify(profile))}; ${cookieAttr(origin, 60 * 60 * 24 * 30)}`,
      );
    }
    return out;
  }

  function hasSessionCookie(request: Request): boolean {
    return Boolean(readCookie(request, ACCESS_COOKIE) || readCookie(request, REFRESH_COOKIE));
  }

  async function authenticate(request: Request): Promise<AuthenticateResult> {
    const bearer = extractBearer(request);
    const token = bearer ?? readCookie(request, ACCESS_COOKIE);
    const profile = bearer ? null : parseProfileCookie(readCookie(request, PROFILE_COOKIE));
    const origin = new URL(request.url).origin;

    if (token) {
      try {
        const claims = await verifier.verify(token);
        if (
          config.isRevoked &&
          (await config.isRevoked({ sub: claims.sub, sid: claims.sid ?? null }))
        ) {
          return { user: null, setCookies: bearer ? [] : clearSessionCookies(origin) };
        }
        return { user: toRemyUser(claims, profile), setCookies: [] };
      } catch {
        // Bearer tokens fail immediately (mobile refreshes via remyId.accessToken({ forceRefresh: true })).
        if (bearer) {
          return { user: null, setCookies: [] };
        }
      }
    }

    const refresh = readCookie(request, REFRESH_COOKIE);
    if (!refresh) {
      return { user: null, setCookies: [] };
    }

    const exchanged = await exchangeToken(
      issuer,
      new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refresh,
        resource: audience,
      }),
      fetchImpl,
    );
    if (!exchanged.ok) {
      return { user: null, setCookies: [] };
    }

    try {
      const claims = await verifier.verify(exchanged.tokens.accessToken);
      if (
        config.isRevoked &&
        (await config.isRevoked({ sub: claims.sub, sid: claims.sid ?? null }))
      ) {
        return { user: null, setCookies: clearSessionCookies(origin) };
      }
      const nextProfile = extractProfile(exchanged.tokens.idToken) ?? profile;
      return {
        user: toRemyUser(claims, nextProfile),
        setCookies: tokenCookies(origin, exchanged.tokens),
      };
    } catch {
      return { user: null, setCookies: [] };
    }
  }

  async function handleAuth(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(authPrefix)) {
      return null;
    }
    const sub = url.pathname.slice(authPrefix.length) || "/";
    const redirectUri = `${url.origin}${authPrefix}/callback`;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (sub === "/login") {
      const state = randomToken();
      const pkceVerifier = randomToken();
      const challenge = await pkceChallenge(pkceVerifier);
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: scopes,
        resource: audience,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
      });
      const provider = url.searchParams.get("provider") ?? url.searchParams.get("idp_hint");
      if (provider === "google" || provider === "apple" || provider === "email") {
        params.set("idp_hint", provider);
      }
      const prompt = url.searchParams.get("prompt");
      if (prompt === "login" || prompt === "consent" || prompt === "select_account") {
        params.set("prompt", prompt);
      }
      const rawReturnTo = url.searchParams.get("returnTo") ?? "";
      const returnTo =
        rawReturnTo.startsWith("/") && !rawReturnTo.startsWith("//") ? rawReturnTo : "/";
      const headers = new Headers({
        location: `${issuer}/oauth2/authorize?${params.toString()}`,
        "cache-control": "no-store",
      });
      headers.append(
        "set-cookie",
        `${PKCE_COOKIE}=${encodeURIComponent(`${state}.${pkceVerifier}.${returnTo}`)}; ${cookieAttr(url.origin, 600)}`,
      );
      return new Response(null, { status: 302, headers });
    }

    if (sub === "/callback") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const err = url.searchParams.get("error");
      if (err) {
        return Response.redirect(`${url.origin}/?error=${encodeURIComponent(err)}`, 302);
      }
      const saved = readCookie(request, PKCE_COOKIE) ?? "";
      const firstDot = saved.indexOf(".");
      const secondDot = firstDot === -1 ? -1 : saved.indexOf(".", firstDot + 1);
      const expectedState = firstDot === -1 ? "" : saved.slice(0, firstDot);
      const pkceVerifier =
        firstDot === -1
          ? ""
          : secondDot === -1
            ? saved.slice(firstDot + 1)
            : saved.slice(firstDot + 1, secondDot);
      const rawReturnTo = secondDot === -1 ? "/" : saved.slice(secondDot + 1);
      const returnTo =
        rawReturnTo.startsWith("/") && !rawReturnTo.startsWith("//") ? rawReturnTo : "/";
      if (!code || !state || !expectedState || state !== expectedState || !pkceVerifier) {
        return Response.redirect(`${url.origin}/?error=invalid_state`, 302);
      }
      const exchanged = await exchangeToken(
        issuer,
        new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          redirect_uri: redirectUri,
          code_verifier: pkceVerifier,
          resource: audience,
        }),
        fetchImpl,
      );
      if (!exchanged.ok) {
        return Response.redirect(
          `${url.origin}/?error=${encodeURIComponent(`token_exchange_failed_${exchanged.status}`)}`,
          302,
        );
      }
      const headers = new Headers({
        location: `${url.origin}${returnTo}`,
        "cache-control": "no-store",
      });
      headers.append("set-cookie", `${PKCE_COOKIE}=; ${cookieAttr(url.origin, 0)}`);
      for (const cookie of tokenCookies(url.origin, exchanged.tokens)) {
        headers.append("set-cookie", cookie);
      }
      return new Response(null, { status: 302, headers });
    }

    if (sub === "/logout") {
      const refresh = readCookie(request, REFRESH_COOKIE);
      if (refresh) {
        // Best-effort revocation at Remy ID; always clear local cookies.
        await fetchImpl(`${issuer}/oauth2/revoke`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            token: refresh,
            token_type_hint: "refresh_token",
          }),
        }).catch(() => undefined);
      }
      const headers = new Headers({ location: `${url.origin}/`, "cache-control": "no-store" });
      for (const cookie of clearSessionCookies(url.origin)) {
        headers.append("set-cookie", cookie);
      }
      return new Response(null, { status: 302, headers });
    }

    if (sub === "/events" && request.method === "POST") {
      const ct = request.headers.get("content-type") ?? "";
      const token = (await request.text()).trim();
      if (!ct.includes("secevent+jwt") || token.split(".").length !== 3) {
        return new Response(JSON.stringify({ error: "invalid_security_event_token" }), {
          status: 400,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      if (!verifier.verifySecurityEvent) {
        return new Response(JSON.stringify({ error: "security_event_verification_unavailable" }), {
          status: 500,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      let verifiedClaims: object;
      try {
        verifiedClaims = await verifier.verifySecurityEvent(token, [clientId, audience]);
      } catch {
        return new Response(JSON.stringify({ error: "invalid_security_event_signature" }), {
          status: 401,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      if (config.onSecurityEvent) {
        await config.onSecurityEvent(parseVerifiedSecurityEvent(token, verifiedClaims));
      }
      return new Response(null, { status: 202 });
    }

    if (sub === "/health") {
      return new Response(JSON.stringify({ ok: true, issuer, audience, clientId }), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          ...corsHeaders,
        },
      });
    }

    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  function rpcHandler(router: Router<RemyRpcContext>): (request: Request) => Promise<Response> {
    const handler = new RPCHandler(router);
    return async (request: Request): Promise<Response> => {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
      const { user, setCookies } = await authenticate(request);
      const { matched, response } = await handler.handle(request, {
        prefix: rpcPrefix,
        context: { request, user } satisfies RemyRpcContext,
      });
      if (!matched) {
        return new Response(JSON.stringify({ error: "not_found" }), {
          status: 404,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            ...corsHeaders,
          },
        });
      }
      const headers = new Headers(response.headers);
      for (const [k, v] of Object.entries(corsHeaders)) {
        if (!headers.has(k)) {
          headers.set(k, v);
        }
      }
      headers.set("cache-control", "no-store");
      for (const cookie of setCookies) {
        headers.append("set-cookie", cookie);
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    };
  }

  return {
    issuer,
    audience,
    clientId,
    authPrefix,
    rpcPrefix,
    hasSessionCookie,
    authenticate,
    handleAuth,
    rpcHandler,
  };
}
