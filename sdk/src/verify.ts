/**
 * Checking Remy ID access tokens in an app's API (a Worker, Bun or Node server), locally against
 * Remy ID's JWKS (RFC 9068): `import { createAccessTokenVerifier } from
 * "remy-id-verify"`. The same checks as the Rust client's `AccessTokenVerifier`.
 *
 * An app that asks for its resource (`api://<app id>`, the plugin's `resource` setting) gets JWT
 * access tokens. The verifier finds the JWKS through discovery, keeps it for `jwksTtlSeconds` (so a
 * key Remy ID revoked stops being trusted within that time), fetches it again when a token names
 * a key it doesn't have (rotation; at most once per `refetchCooldownSeconds`), and keeps using
 * the last copy while Remy ID can't be reached.
 *
 * What local checking can't see: a token stays valid until it expires (Remy ID issues apps' for
 * 15 minutes), even after the person signs out, is disabled, or their refresh token is revoked.
 *
 * No DOM or runtime types: it uses only `fetch`, WebCrypto Ed25519 and `TextDecoder`, which every
 * current browser, Bun, Node 20+, Deno and Cloudflare Workers have.
 */

import { RemyIdError } from "./index.js";

/** The `typ` header of an access token (RFC 9068 §2.1): an id_token can't pass as one. */
export const ACCESS_TOKEN_TYP = "at+jwt";
/** The `typ` header of a Security Event Token (RFC 8417 §2.3). */
export const SECURITY_EVENT_TYP = "secevent+jwt";

/** Verified Security Event Token payload (RFC 8417). */
export interface SecurityEventClaims {
  iss: string;
  aud: string | Array<string>;
  jti: string;
  iat: number;
  events: JsonObject;
  sub_id?: JsonObject;
  sub?: string;
  readonly [claim: string]: Json | undefined;
}

/** A JSON value, as a token or Remy ID's documents carry it. */
export type Json = string | number | boolean | null | Array<Json> | JsonObject;

/** A JSON object. */
export interface JsonObject {
  readonly [key: string]: Json | undefined;
}

/** The verified claims. Link your records by `sub`: Remy ID's id for the person. */
export interface AccessTokenClaims {
  iss: string;
  /** The person (Remy ID's user id). */
  sub: string;
  /** The app's resource, plus Remy ID's userinfo endpoint when `openid` was granted. */
  aud: string | Array<string>;
  exp: number;
  iat?: number;
  nbf?: number;
  /** The app client the token was issued to. */
  client_id: string;
  azp?: string;
  /** The granted scopes, space-separated. */
  scope?: string;
  /** The Remy ID session it came from, while that session lasts. */
  sid?: string;
  jti?: string;
  /** Every other claim, as sent. */
  readonly [claim: string]: Json | undefined;
}

/** One key of a JSON Web Key Set. Only OKP / Ed25519 signing keys are used. */
export interface Jwk {
  kty: string;
  kid?: string;
  crv?: string;
  x?: string;
  alg?: string;
  use?: string;
}

export interface Jwks {
  keys: Array<Jwk>;
}

/** What an access token must say. */
export interface AccessExpectations {
  /** Remy ID's issuer (from discovery), compared exactly. */
  issuer: string;
  /** The app's resource, which must be in `aud`: `api://<app id>`. */
  audience: string;
  /** Now, in seconds since the Unix epoch. Default: the clock. */
  now?: number;
  /** Allowed clock skew in seconds. Default 60. */
  leewaySeconds?: number;
}

/** Why a token was refused (the Rust client's `TokenError`). */
export type AccessTokenRefusal =
  | "malformed"
  | "algorithm"
  | "critical_header"
  | "type"
  | "unknown_key"
  | "bad_key"
  | "signature"
  | "issuer"
  | "audience"
  | "expired"
  | "not_yet_valid";

/** A refused token: answer 401. `code` is `access_token`; `reason` says which check failed. */
export class AccessTokenError extends RemyIdError {
  readonly reason: AccessTokenRefusal;

  constructor(reason: AccessTokenRefusal, message: string) {
    super("access_token", `access token: ${message}`);
    this.name = "AccessTokenError";
    this.reason = reason;
  }
}

type Fetch = (
  url: string,
  init?: { headers?: Record<string, string>; redirect?: "manual" },
) => Promise<{ ok: boolean; status: number; json(): Promise<Json> }>;

interface EdKey {
  readonly type: string;
}

// The runtime this file needs, declared here so it builds without DOM or runtime typings.
declare const fetch: Fetch;
declare const crypto: {
  subtle: {
    importKey(
      format: "jwk",
      key: { kty: string; crv: string; x: string },
      algorithm: { name: "Ed25519" },
      extractable: false,
      usages: Array<"verify">,
    ): Promise<EdKey>;
    verify(
      algorithm: { name: "Ed25519" },
      key: EdKey,
      signature: Uint8Array,
      data: Uint8Array,
    ): Promise<boolean>;
  };
};
declare const TextDecoder: new () => { decode(bytes: Uint8Array): string };
declare const URL: new (text: string) => Url;

interface Url {
  href: string;
  origin: string;
  pathname: string;
  protocol: string;
  hostname: string;
  search: string;
  hash: string;
}

/**
 * Verifies access token `token` against `jwks` and `expect` (RFC 9068 §4: `typ` at+jwt, EdDSA
 * signature by a key in the set, `iss`, `aud`, `exp`, `nbf`/`iat`), and returns its claims.
 * Throws {@link AccessTokenError}. Which scopes or clients an endpoint takes is the app's to
 * decide, on the returned claims.
 */
export async function verifyAccessToken(
  token: string,
  jwks: Jwks,
  expect: AccessExpectations,
): Promise<AccessTokenClaims> {
  return verifyWithCache(token, jwks, expect);
}

async function verifyEd25519Jws(
  token: string,
  jwks: Jwks,
  expectedTyp: string,
  keyCache?: Map<string, EdKey>,
): Promise<JsonObject> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new AccessTokenError("malformed", "not a compact JWS");
  }
  const [h = "", p = "", s = ""] = parts;
  const header = decodeJson(h);
  if (header.alg !== "EdDSA" && header.alg !== "Ed25519") {
    throw new AccessTokenError(
      "algorithm",
      `alg ${JSON.stringify(header.alg)} is not accepted (Remy ID signs with EdDSA)`,
    );
  }
  if (header.crit !== undefined) {
    throw new AccessTokenError("critical_header", "critical header extensions are not supported");
  }
  const typ = typeof header.typ === "string" ? header.typ.toLowerCase() : "";
  if (typ.replace(/^application\//, "") !== expectedTyp) {
    throw new AccessTokenError("type", `typ is ${JSON.stringify(header.typ)}, not ${expectedTyp}`);
  }
  if (header.kid !== undefined && typeof header.kid !== "string") {
    throw new AccessTokenError("malformed", "kid must be a string");
  }
  const kid = header.kid;
  const jwk = selectKey(jwks, kid);
  const cacheKey = `${jwk.kid ?? ""}:${jwk.x ?? ""}`;
  let key = keyCache?.get(cacheKey);
  if (!key) {
    key = await importKey(jwk);
    keyCache?.set(cacheKey, key);
  }
  const signature = base64UrlDecode(s);
  const signed = encodeAscii(`${h}.${p}`);
  const good =
    signature.length === 64 &&
    (await crypto.subtle.verify({ name: "Ed25519" }, key, signature, signed));
  if (!good) {
    throw new AccessTokenError("signature", "the signature does not verify");
  }
  return decodeJson(p);
}

async function verifyWithCache(
  token: string,
  jwks: Jwks,
  expect: AccessExpectations,
  keyCache?: Map<string, EdKey>,
): Promise<AccessTokenClaims> {
  const payload = await verifyEd25519Jws(token, jwks, ACCESS_TOKEN_TYP, keyCache);
  const claims = toClaims(payload);
  if (claims.iss !== expect.issuer) {
    throw new AccessTokenError("issuer", `iss is ${claims.iss}, expected ${expect.issuer}`);
  }
  const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
  if (!audiences.includes(expect.audience)) {
    throw new AccessTokenError("audience", "aud does not contain the expected audience");
  }
  const now = expect.now ?? Math.floor(Date.now() / 1000);
  const leeway = expect.leewaySeconds ?? 60;
  if (claims.exp + leeway <= now) {
    throw new AccessTokenError("expired", "expired");
  }
  const future = (t: number | undefined) => t !== undefined && t - leeway > now;
  if (future(claims.iat) || future(claims.nbf)) {
    throw new AccessTokenError("not_yet_valid", "not valid yet (iat or nbf is in the future)");
  }
  return claims;
}

async function verifySetWithCache(
  token: string,
  jwks: Jwks,
  expect: {
    issuer: string;
    audiences: ReadonlyArray<string>;
    now?: number;
    leewaySeconds?: number;
  },
  keyCache?: Map<string, EdKey>,
): Promise<SecurityEventClaims> {
  const payload = await verifyEd25519Jws(token, jwks, SECURITY_EVENT_TYP, keyCache);
  const { iss, aud, jti, iat, events } = payload;
  const audience =
    typeof aud === "string" ? aud : Array.isArray(aud) ? aud.filter(isString) : undefined;
  if (
    typeof iss !== "string" ||
    typeof jti !== "string" ||
    jti === "" ||
    typeof iat !== "number" ||
    !Number.isFinite(iat) ||
    !isObject(events) ||
    audience === undefined ||
    (Array.isArray(aud) && audience.length !== aud.length)
  ) {
    throw new AccessTokenError("malformed", "missing iss, aud, jti, iat or events");
  }
  if (iss !== expect.issuer) {
    throw new AccessTokenError("issuer", `iss is ${iss}, expected ${expect.issuer}`);
  }
  const tokenAudiences = typeof audience === "string" ? [audience] : audience;
  if (!tokenAudiences.some((a) => expect.audiences.includes(a))) {
    throw new AccessTokenError("audience", "aud does not match expected client or audience");
  }
  const now = expect.now ?? Math.floor(Date.now() / 1000);
  const leeway = expect.leewaySeconds ?? 60;
  if (iat - leeway > now) {
    throw new AccessTokenError("not_yet_valid", "iat is in the future");
  }
  return {
    ...payload,
    iss,
    aud: audience,
    jti,
    iat,
    events,
    sub_id: isObject(payload.sub_id) ? payload.sub_id : undefined,
    sub: stringOf(payload.sub),
  };
}

/** The claims, with the registered ones typed; refused when one Remy ID always sends is missing. */
function toClaims(payload: JsonObject): AccessTokenClaims {
  const { iss, sub, aud, exp, client_id: clientId } = payload;
  const audience =
    typeof aud === "string" ? aud : Array.isArray(aud) ? aud.filter(isString) : undefined;
  if (
    typeof iss !== "string" ||
    typeof sub !== "string" ||
    sub === "" ||
    typeof exp !== "number" ||
    !Number.isFinite(exp) ||
    typeof clientId !== "string" ||
    audience === undefined ||
    (Array.isArray(aud) && audience.length !== aud.length)
  ) {
    throw new AccessTokenError("malformed", "missing iss, sub, aud, exp or client_id");
  }
  const iat = optionalNumber(payload.iat, "iat");
  const nbf = optionalNumber(payload.nbf, "nbf");
  return {
    ...payload,
    iss,
    sub,
    aud: audience,
    exp,
    client_id: clientId,
    iat,
    nbf,
    azp: stringOf(payload.azp),
    scope: stringOf(payload.scope),
    sid: stringOf(payload.sid),
    jti: stringOf(payload.jti),
  };
}

function isString(value: Json): value is string {
  return typeof value === "string";
}

function stringOf(value: Json | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: Json | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AccessTokenError("malformed", `${name} must be a finite number`);
  }
  return value;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `claims` granted `scope`. */
export function hasScope(claims: AccessTokenClaims, scope: string): boolean {
  if (!scope || /\s/.test(scope)) {
    return false;
  }
  return (claims.scope ?? "").split(/\s+/).includes(scope);
}

export interface AccessTokenVerifierOptions {
  /** Remy ID's issuer, or just its origin (`https://remy-id.ubuntusoftware.net`). */
  issuer: string;
  /** The app's resource, `api://<app id>` (`bun run setup app` prints it). */
  audience: string;
  /** Clock skew allowed on `exp`, `iat` and `nbf`. Default 60. */
  leewaySeconds?: number;
  /** How long a fetched JWKS is trusted: the longest a revoked key is still accepted. Default 300. */
  jwksTtlSeconds?: number;
  /** The least time between two fetches an unknown `kid` (or a failed fetch) causes. Default 30. */
  refetchCooldownSeconds?: number;
  /** The `fetch` to use. Default: the global one. */
  fetch?: Fetch;
  /** The clock, in milliseconds. Default `Date.now`. */
  now?: () => number;
}

export interface AccessTokenVerifier {
  /**
   * Checks `token` (the bearer value, without `Bearer `) and returns its claims. Throws
   * {@link AccessTokenError} (code `access_token`: answer 401) or a `RemyIdError` with code
   * `discovery` or `network` when the JWKS could not be had at all (answer 503).
   */
  verify(token: string): Promise<AccessTokenClaims>;
  /**
   * Cryptographically verifies an RFC 8417 Security Event Token (`typ: "secevent+jwt"`) signed by
   * Remy ID's JWKS against `issuer` and `expectedAudiences` (typically `[clientId, audience]`).
   */
  verifySecurityEvent?(
    token: string,
    expectedAudiences: ReadonlyArray<string>,
  ): Promise<SecurityEventClaims>;
}

interface Metadata {
  issuer: string;
  jwksUri: string;
}

interface KeySet {
  jwks: Jwks;
  imported: Map<string, EdKey>;
  loadedAt: number;
  fetchedAt: number;
  refreshAt: number;
}

const MAX_STALE_MS = 24 * 60 * 60 * 1000;

/** A verifier for one app's API. Create it once and share it: it keeps the JWKS between calls. */
export function createAccessTokenVerifier(
  options: AccessTokenVerifierOptions,
): AccessTokenVerifier {
  const issuer = parseUrl(options.issuer.trim(), "issuer");
  if (issuer.search !== "" || issuer.hash !== "") {
    throw new RemyIdError("config", "issuer must not contain a query or fragment");
  }
  checkSecure(issuer, "issuer");
  const audience = options.audience.trim();
  if (!/^[a-z][a-z0-9+.-]*:[^#]+$/i.test(audience)) {
    throw new RemyIdError(
      "config",
      `audience ${JSON.stringify(audience)} must be an absolute URI without a fragment, e.g. api://<app id>`,
    );
  }
  const doFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const clock = options.now ?? Date.now;
  const leewaySeconds = options.leewaySeconds ?? 60;
  const ttl = (options.jwksTtlSeconds ?? 300) * 1000;
  const cooldown = (options.refetchCooldownSeconds ?? 30) * 1000;

  // Store only resolved data, never in-flight fetch promises (Cloudflare Workers forbids sharing
  // I/O promises across requests).
  let metadata: Metadata | undefined;
  let keys: KeySet | undefined;

  async function getJson(url: string, what: string): Promise<JsonObject> {
    let res: Awaited<ReturnType<Fetch>>;
    try {
      res = await doFetch(url, { headers: { accept: "application/json" }, redirect: "manual" });
    } catch (error) {
      throw new RemyIdError("network", `${what}: ${String(error)}`);
    }
    if (!res.ok) {
      throw new RemyIdError("discovery", `${what}: HTTP ${res.status}`);
    }
    const body = await res.json().catch(() => null);
    if (!isObject(body)) {
      throw new RemyIdError("discovery", `${what}: not a JSON object`);
    }
    return body;
  }

  async function discover(): Promise<Metadata> {
    if (metadata) {
      return metadata;
    }
    const base = issuer.href.replace(/\/+$/, "");
    const doc = await getJson(`${base}/.well-known/openid-configuration`, "discovery");
    const docIssuer = stringOf(doc.issuer) ?? "";
    const named = docIssuer.replace(/\/+$/, "");
    const originOnly = issuer.pathname === "/" || issuer.pathname === "";
    const ok = originOnly ? named !== "" && safeOrigin(named) === issuer.origin : named === base;
    if (!ok) {
      throw new RemyIdError(
        "discovery",
        `the document at ${base} names issuer ${String(doc.issuer)}; configure that issuer`,
      );
    }
    if (typeof doc.jwks_uri !== "string") {
      throw new RemyIdError("discovery", "discovery has no jwks_uri");
    }
    checkSecure(parseUrl(doc.jwks_uri, "jwks_uri"), "jwks_uri");
    metadata = { issuer: docIssuer, jwksUri: doc.jwks_uri };
    return metadata;
  }

  async function fetchJwks(): Promise<Jwks> {
    const { jwksUri } = await discover();
    const body = await getJson(jwksUri, "jwks");
    return { keys: Array.isArray(body.keys) ? body.keys.flatMap(toJwk) : [] };
  }

  /** The kept key set while fresh; else fetch. A failed fetch keeps the last set up to 24h. */
  async function jwks(unknownKey: boolean): Promise<KeySet> {
    const now = clock();
    if (keys) {
      const due = unknownKey ? now - keys.fetchedAt >= cooldown : now >= keys.refreshAt;
      if (!due) {
        return keys;
      }
    }
    try {
      const fresh = await fetchJwks();
      const loadedAt = clock();
      keys = {
        jwks: fresh,
        imported: new Map(),
        loadedAt,
        fetchedAt: loadedAt,
        refreshAt: loadedAt + ttl,
      };
      return keys;
    } catch (error) {
      const failedAt = clock();
      if (!keys || failedAt - keys.loadedAt >= MAX_STALE_MS) {
        keys = undefined;
        throw error;
      }
      keys = { ...keys, fetchedAt: failedAt, refreshAt: failedAt + cooldown };
      return keys;
    }
  }

  return {
    async verify(token) {
      const meta = await discover();
      const expect: AccessExpectations = {
        issuer: meta.issuer,
        audience,
        now: Math.floor(clock() / 1000),
        leewaySeconds,
      };
      try {
        const set = await jwks(false);
        return await verifyWithCache(token, set.jwks, expect, set.imported);
      } catch (error) {
        // A key Remy ID added since the JWKS was fetched: fetch it again (rate-limited), once.
        if (error instanceof AccessTokenError && error.reason === "unknown_key") {
          const set = await jwks(true);
          return verifyWithCache(token, set.jwks, expect, set.imported);
        }
        throw error;
      }
    },
    async verifySecurityEvent(token, expectedAudiences) {
      const meta = await discover();
      const expect = {
        issuer: meta.issuer,
        audiences: expectedAudiences,
        now: Math.floor(clock() / 1000),
        leewaySeconds,
      };
      try {
        const set = await jwks(false);
        return await verifySetWithCache(token, set.jwks, expect, set.imported);
      } catch (error) {
        if (error instanceof AccessTokenError && error.reason === "unknown_key") {
          const set = await jwks(true);
          return verifySetWithCache(token, set.jwks, expect, set.imported);
        }
        throw error;
      }
    },
  };
}

/** A JWKS entry, if it is a key at all. */
function toJwk(value: Json): Array<Jwk> {
  if (!isObject(value) || typeof value.kty !== "string") {
    return [];
  }
  return [
    {
      kty: value.kty,
      kid: stringOf(value.kid),
      crv: stringOf(value.crv),
      x: stringOf(value.x),
      alg: stringOf(value.alg),
      use: stringOf(value.use),
    },
  ];
}

function selectKey(jwks: Jwks, kid: string | undefined): Jwk {
  const usable = (jwks.keys ?? []).filter(
    (k) =>
      k.kty === "OKP" &&
      k.crv === "Ed25519" &&
      (k.use === undefined || k.use === "sig") &&
      (k.alg === undefined || k.alg === "EdDSA" || k.alg === "Ed25519"),
  );
  const key =
    kid === undefined
      ? usable.length === 1
        ? usable[0]
        : undefined
      : usable.find((k) => k.kid === kid);
  if (!key) {
    throw new AccessTokenError(
      "unknown_key",
      `no Ed25519 signing key ${JSON.stringify(kid ?? null)} in the JWKS`,
    );
  }
  return key;
}

async function importKey(jwk: Jwk): Promise<EdKey> {
  try {
    if (typeof jwk.x !== "string" || base64UrlDecode(jwk.x).length !== 32) {
      throw new Error("x");
    }
    return await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: jwk.x },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
  } catch {
    throw new AccessTokenError("bad_key", "the JWKS key is not a usable Ed25519 key");
  }
}

function decodeJson(part: string): JsonObject {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(base64UrlDecode(part)));
    if (isObject(value)) {
      return value;
    }
  } catch {
    // falls through
  }
  throw new AccessTokenError("malformed", "not a compact JWS");
}

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Unpadded base64url to bytes; anything else (padding, `+`, `/`, stray bits) is malformed. */
function base64UrlDecode(input: string): Uint8Array {
  if (input.length % 4 === 1) {
    throw new AccessTokenError("malformed", "bad base64url");
  }
  const out = new Uint8Array(Math.floor((input.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let i = 0;
  for (const char of input) {
    const n = B64URL.indexOf(char);
    if (n < 0) {
      throw new AccessTokenError("malformed", "bad base64url");
    }
    value = (value << 6) | n;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[i++] = (value >> bits) & 0xff;
    }
  }
  if ((value & ((1 << bits) - 1)) !== 0) {
    throw new AccessTokenError("malformed", "bad base64url");
  }
  return out;
}

function encodeAscii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    out[i] = text.charCodeAt(i);
  }
  return out;
}

function parseUrl(text: string, what: string): Url {
  try {
    return new URL(text);
  } catch {
    throw new RemyIdError("config", `${what} ${JSON.stringify(text)} is not a URL`);
  }
}

function safeOrigin(text: string): string | null {
  try {
    return new URL(text).origin;
  } catch {
    return null;
  }
}

/** https, or http to a loopback host (local development). */
function checkSecure(url: Url, what: string): void {
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new RemyIdError("config", `${what} must be https (http only on localhost): ${url.href}`);
  }
}
