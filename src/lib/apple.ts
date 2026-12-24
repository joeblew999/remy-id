// Sign in with Apple, server side (plans/apps-on-remy-id.md: Remy ID is the only service that talks
// to Apple). Workers-compatible: Web Crypto and fetch only, and every network call takes an
// injectable fetch so tests run against a fake Apple (tests/_fake-apple.ts) and never the network.
//
// What lives here:
//   1. the client secret: an ES256 JWT signed with the Sign in with Apple key (.p8), minted in the
//      Worker and rotated in memory (see "Client secret" below for where it lives and why);
//   2. the setup probe (`probeAppleSetup`): does Apple accept the Services ID + return URL, and the
//      key / Team ID / Key ID? Also `probeAppleClientGone` for setup.remove;
//   3. revoking a person's Apple tokens (`revokeAppleToken`, `revokeAppleForUser`): Apple requires
//      it when someone deletes their account, and identity-lifecycle's delete path calls it;
//   4. Apple's server-to-server notifications (`verifyAppleNotification`): Apple-signed JWTs about
//      email forwarding, revoked consent and deleted Apple Accounts, returned as typed events, plus
//      `planAppleNotice`, the decision of what Remy ID does about each.
import { symmetricDecrypt } from "better-auth/crypto";
import { z } from "zod";
import type { D1DatabaseLike } from "./admin";
import { readStringProp } from "./setup-spec";

export const APPLE_ISSUER = "https://appleid.apple.com";
export const APPLE_AUTHORIZE_URL = `${APPLE_ISSUER}/auth/authorize`;
export const APPLE_TOKEN_URL = `${APPLE_ISSUER}/auth/token`;
export const APPLE_REVOKE_URL = `${APPLE_ISSUER}/auth/revoke`;
export const APPLE_KEYS_URL = `${APPLE_ISSUER}/auth/keys`;

/** Better Auth's provider id: `account.providerId` of every Sign in with Apple link. */
export const APPLE_PROVIDER_ID = "apple";

/** Where Apple's private relay addresses end (users who chose "Hide My Email"). */
export const APPLE_PRIVATE_RELAY_DOMAIN = "privaterelay.appleid.com";

/**
 * Worker secrets (and NodeWarden items in Projects/remy-id) that hold the Apple settings. The
 * Services ID keeps the name the checklist always used; the key replaces a stored client secret.
 */
export const APPLE_ENV = {
  servicesId: "APPLE_CLIENT_ID",
  teamId: "APPLE_TEAM_ID",
  keyId: "APPLE_KEY_ID",
  privateKey: "APPLE_PRIVATE_KEY",
} as const;

export type AppleFetch = (input: string, init?: RequestInit) => Promise<Response>;

// ── Settings ─────────────────────────────────────────────────────────────────────

/** The Sign in with Apple key: what the org team's Keys page gives you, once. */
export interface AppleKey {
  /** 10 characters, top right of the Apple Developer account ("Team ID"). */
  teamId: string;
  /** 10 characters, from AuthKey_<KEY_ID>.p8. */
  keyId: string;
  /** The .p8 file's contents (PKCS#8 PEM, EC P-256). Never printed or logged. */
  privateKeyPem: string;
}

export interface AppleSettings extends AppleKey {
  /** The Services ID web sign-in uses as client_id (e.g. net.ubuntusoftware.remy-id). */
  servicesId: string;
}

/** The Apple settings in a Worker env (or any object with those names), or null if any is missing. */
export function readAppleSettings(env: unknown): AppleSettings | null {
  const settings = {
    servicesId: readStringProp(env, APPLE_ENV.servicesId),
    teamId: readStringProp(env, APPLE_ENV.teamId).toUpperCase(),
    keyId: readStringProp(env, APPLE_ENV.keyId).toUpperCase(),
    privateKeyPem: readStringProp(env, APPLE_ENV.privateKey),
  };
  return Object.values(settings).every(Boolean) ? settings : null;
}

/**
 * Every client_id Apple may name as `aud`: the Services ID, then each app's bundle ID (from the
 * "add app" registry, src/lib/app-registry.ts registryAppleBundleIds; never hardcoded).
 */
export function appleAudiences(
  servicesId: string,
  bundleIds: ReadonlyArray<string>,
): Array<string> {
  return [...new Set([servicesId, ...bundleIds].filter(Boolean))];
}

/** Names of the Apple settings missing from `env` (all four when Apple isn't set up). */
export function missingAppleSettings(env: unknown): Array<string> {
  return Object.values(APPLE_ENV).filter((name) => !readStringProp(env, name));
}

const APPLE_TEN = /^[A-Z0-9]{10}$/;
/** Services IDs and bundle IDs: reverse-DNS, letters, digits, hyphens and dots. */
const APPLE_IDENTIFIER = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export function isAppleTeamOrKeyId(value: string): boolean {
  return APPLE_TEN.test(value);
}

export function isAppleIdentifier(value: string): boolean {
  return APPLE_IDENTIFIER.test(value);
}

/** Problems a person can fix before anything is sent to Apple (format only; never echoes the key). */
export function appleSettingsProblems(settings: Partial<AppleSettings>): Array<string> {
  const problems: Array<string> = [];
  if (!settings.teamId || !isAppleTeamOrKeyId(settings.teamId)) {
    problems.push(
      "Team ID must be the 10 letters and digits shown in the Apple Developer account.",
    );
  }
  if (!settings.keyId || !isAppleTeamOrKeyId(settings.keyId)) {
    problems.push("Key ID must be the 10 letters and digits from AuthKey_<KEY_ID>.p8.");
  }
  if (settings.servicesId !== undefined && !isAppleIdentifier(settings.servicesId)) {
    problems.push("Services ID must look like net.ubuntusoftware.remy-id (reverse-DNS).");
  }
  if (!settings.privateKeyPem || pemToDer(settings.privateKeyPem) === null) {
    problems.push("The key must be the AuthKey_<KEY_ID>.p8 file Apple let you download once.");
  }
  return problems;
}

// ── Encoding ─────────────────────────────────────────────────────────────────────

function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64urlDecode(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    return null;
  }
  const b64 = value.replaceAll("-", "+").replaceAll("_", "/");
  try {
    const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const utf8 = new TextEncoder();

function encodeJson(value: unknown): string {
  return base64urlEncode(utf8.encode(JSON.stringify(value)));
}

/** JSON text parsed with `schema`, or null when it isn't JSON or doesn't match. */
function parseJsonWith<S extends z.ZodType>(text: string, schema: S): z.infer<S> | null {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A base64url JWT segment parsed with `schema`, or null. */
function decodeSegment<S extends z.ZodType>(segment: string, schema: S): z.infer<S> | null {
  const bytes = base64urlDecode(segment);
  return bytes ? parseJsonWith(new TextDecoder().decode(bytes), schema) : null;
}

/**
 * The DER bytes of a .p8 file: PEM with its BEGIN/END lines, the same squeezed onto one line with
 * literal "\n"s (how some secret stores hand it back), or the bare base64. Null if it isn't one.
 */
export function pemToDer(pem: string): Uint8Array<ArrayBuffer> | null {
  const body = pem
    .replaceAll(String.raw`\n`, "\n")
    .replace(/-----BEGIN [A-Z ]+-----/, "")
    .replace(/-----END [A-Z ]+-----/, "")
    .replaceAll(/\s+/g, "");
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) {
    return null;
  }
  try {
    const binary = atob(body);
    const der = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    // A PKCS#8 PrivateKeyInfo is an ASN.1 SEQUENCE.
    return der.length > 32 && der[0] === 0x30 ? der : null;
  } catch {
    return null;
  }
}

// ── Client secret ────────────────────────────────────────────────────────────────
// Apple wants a JWT as the client_secret: ES256, kid = Key ID, iss = Team ID, sub = the client_id
// (the Services ID for web sign-in, or an app's bundle ID for a code a phone obtained), aud =
// https://appleid.apple.com, and exp at most 6 months after iat.
//
// Where it lives (decision): minted in the Worker from the .p8 (Worker secret APPLE_PRIVATE_KEY)
// and kept in isolate memory, renewed when less than half its 1-day life is left. Not a stored
// JWT (a 180-day secret pasted into a Worker secret expires silently and needs a person to rotate
// it; nothing to rotate here), and not cached in the runtime_setting table: D1 is readable by
// anyone with database access (console, exports, MCP tools), Worker secrets are write-only, and
// signing costs well under a millisecond, so a cache saves nothing worth a copy of a credential.
// One key mints a secret for any client_id on the team, which native apps need anyway: tokens a
// phone obtained are refreshed and revoked with client_id = its bundle ID.

/** Apple's limit on exp - iat: 15,777,000 seconds (6 months). */
export const APPLE_CLIENT_SECRET_MAX_SECONDS = 15_777_000;
/** Lifetime of a minted secret. Short, since minting is free: a leaked one dies within a day. */
export const APPLE_CLIENT_SECRET_TTL_SECONDS = 86_400;
/** A cached secret is replaced once less than this is left (half its life: well before expiry). */
export const APPLE_CLIENT_SECRET_RENEW_SECONDS = 43_200;
/** iat is set this far in the past, so a Worker clock slightly ahead of Apple's still passes. */
export const APPLE_CLOCK_SKEW_SECONDS = 60;

export interface AppleClientSecret {
  token: string;
  /** Seconds since the epoch, as in the JWT. */
  issuedAt: number;
  expiresAt: number;
}

export class AppleConfigError extends Error {
  constructor(readonly problems: ReadonlyArray<string>) {
    super(`Sign in with Apple settings are not usable: ${problems.join(" ")}`);
    this.name = "AppleConfigError";
  }
}

const EC_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ES256 = { name: "ECDSA", hash: "SHA-256" } as const;
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** Imported signing keys by PEM (a Worker has one key; a rotation briefly two). */
const signingKeys = new Map<string, Promise<CryptoKey>>();

function importSigningKey(pem: string): Promise<CryptoKey> {
  let key = signingKeys.get(pem);
  if (!key) {
    const der = pemToDer(pem);
    if (!der) {
      return Promise.reject(new AppleConfigError(appleSettingsProblems({ privateKeyPem: pem })));
    }
    key = crypto.subtle.importKey("pkcs8", der, EC_P256, false, ["sign"]);
    key.catch(() => signingKeys.delete(pem));
    signingKeys.set(pem, key);
  }
  return key;
}

/**
 * Null when the .p8 is a P-256 private key Web Crypto can sign with, else what's wrong (without the
 * key's contents). The CLI runs it before storing a file; status runs it on the Worker's copy.
 */
export async function checkApplePrivateKey(pem: string): Promise<string | null> {
  if (!pemToDer(pem)) {
    return "Not a .p8 key file (expected -----BEGIN PRIVATE KEY----- and base64).";
  }
  try {
    await importSigningKey(pem);
    return null;
  } catch {
    return "The .p8 file is not an EC P-256 private key (is it the Sign in with Apple key?).";
  }
}

/**
 * RFC 7638 thumbprint of the key's public half: safe to print and compare (NodeWarden's copy vs
 * the Worker's) without revealing the key. Null when the PEM isn't a usable key.
 */
export async function appleKeyThumbprint(pem: string): Promise<string | null> {
  const der = pemToDer(pem);
  if (!der) {
    return null;
  }
  try {
    const key = await crypto.subtle.importKey("pkcs8", der, EC_P256, true, ["sign"]);
    const jwk = await crypto.subtle.exportKey("jwk", key);
    if (typeof jwk !== "object" || !jwk.x || !jwk.y) {
      return null;
    }
    const canonical = JSON.stringify({ crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y });
    const digest = await crypto.subtle.digest("SHA-256", utf8.encode(canonical));
    return base64urlEncode(new Uint8Array(digest));
  } catch {
    return null;
  }
}

/**
 * Mints a client secret for `clientId`. `ttlSeconds` defaults to a day; anything that would make
 * exp - iat exceed Apple's 6 months is refused rather than silently shortened.
 */
export async function createAppleClientSecret(
  key: AppleKey,
  clientId: string,
  opts: { now?: number; ttlSeconds?: number } = {},
): Promise<AppleClientSecret> {
  const problems = appleSettingsProblems({ ...key, servicesId: clientId });
  if (problems.length > 0) {
    throw new AppleConfigError(problems);
  }
  const ttl = opts.ttlSeconds ?? APPLE_CLIENT_SECRET_TTL_SECONDS;
  if (
    !Number.isInteger(ttl) ||
    ttl <= 0 ||
    ttl + APPLE_CLOCK_SKEW_SECONDS > APPLE_CLIENT_SECRET_MAX_SECONDS
  ) {
    throw new RangeError(
      `An Apple client secret must live 1 to ${APPLE_CLIENT_SECRET_MAX_SECONDS - APPLE_CLOCK_SKEW_SECONDS} seconds (6 months); got ${ttl}.`,
    );
  }
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const issuedAt = now - APPLE_CLOCK_SKEW_SECONDS;
  const expiresAt = now + ttl;
  const signingInput = `${encodeJson({ alg: "ES256", kid: key.keyId })}.${encodeJson({
    iss: key.teamId,
    iat: issuedAt,
    exp: expiresAt,
    aud: APPLE_ISSUER,
    sub: clientId,
  })}`;
  const signature = await crypto.subtle.sign(
    ES256,
    await importSigningKey(key.privateKeyPem),
    utf8.encode(signingInput),
  );
  return {
    token: `${signingInput}.${base64urlEncode(new Uint8Array(signature))}`,
    issuedAt,
    expiresAt,
  };
}

/** The rotation rule: true once less than APPLE_CLIENT_SECRET_RENEW_SECONDS is left. */
export function appleSecretNeedsRenewal(
  secret: Pick<AppleClientSecret, "expiresAt">,
  now = Date.now(),
): boolean {
  return secret.expiresAt * 1000 - now < APPLE_CLIENT_SECRET_RENEW_SECONDS * 1000;
}

const mintedSecrets = new Map<string, AppleClientSecret & { pem: string }>();

/**
 * The client secret for `clientId`, from the isolate's cache while it has more than half its life
 * left, else freshly minted. What src/auth.ts hands Better Auth, and what revokes use.
 */
export async function appleClientSecret(
  key: AppleKey,
  clientId: string,
  now = Date.now(),
): Promise<string> {
  const cacheKey = `${key.teamId}|${key.keyId}|${clientId}`;
  const cached = mintedSecrets.get(cacheKey);
  if (cached && cached.pem === key.privateKeyPem && !appleSecretNeedsRenewal(cached, now)) {
    return cached.token;
  }
  const minted = await createAppleClientSecret(key, clientId, { now });
  mintedSecrets.set(cacheKey, { ...minted, pem: key.privateKeyPem });
  return minted.token;
}

/**
 * The secret appleClientSecret last minted for `clientId`, read synchronously ("" before the first
 * mint). Void reuses one Better Auth instance for an isolate's life (Void 1.19+), longer than a
 * secret lives, so src/auth.ts hands Better Auth a getter over this and renews the cache in a hook
 * (appleClientSecret) before each request: Better Auth reads `clientSecret` only when it calls Apple.
 */
export function currentAppleClientSecret(key: AppleKey, clientId: string): string {
  const cached = mintedSecrets.get(`${key.teamId}|${key.keyId}|${clientId}`);
  return cached && cached.pem === key.privateKeyPem ? cached.token : "";
}

/** Forgets minted secrets, imported keys and Apple's public keys (tests). */
export function resetAppleCachesForTests(): void {
  mintedSecrets.clear();
  signingKeys.clear();
  sharedJwks = null;
}

// ── Setup probe ──────────────────────────────────────────────────────────────────
// Like Google's (src/lib/setup-providers.ts): two unauthenticated requests, no user, no consent,
// no side effects.
//
// Token endpoint: checked against the real Apple on 2026-12-23 (no account; a made-up client):
// Apple looks a code up BEFORE it authenticates the client when the code doesn't look like one of
// its own, so `code=anything` gets invalid_grant even with a garbage secret, and a Google-style
// probe would call every key valid. A code shaped like Apple's (c<32 hex>.0.<4>.<22>) makes it
// check the client first: a secret from an unknown key, or none, got invalid_client. So the probe
// sends APPLE_PROBE_CODE: invalid_grant means Apple accepted the client secret (key, Team ID, Key
// ID and Services ID); invalid_client means it didn't. Confirm both answers on day 7 with the real
// key (plans/mobile-sign-in.md, the day-7 checklist).
//
// Authorize page: Apple answers 200 either way and puts the error in the page's boot data, e.g.
// <script type="application/json" class="boot_args">{"direct":{"errorMessage":"Invalid client.",
// "errorCode":"invalid_client"}}</script> for an unknown client_id (seen 2026-12-23).

/** An Apple-shaped authorization code no one was ever given (see above). */
export const APPLE_PROBE_CODE = "c0123456789abcdef0123456789abcdef.0.abcd.0123456789ABCDEFGHIJKL";

export type AppleSecretProbeResult = "valid" | "invalid_client" | "unknown";
export type AppleAuthorizeProbeResult =
  | "accepted"
  | "redirect_uri_mismatch"
  | "invalid_client"
  | "unknown";

export function classifyAppleTokenError(error: unknown): AppleSecretProbeResult {
  if (error === "invalid_grant") {
    return "valid";
  }
  if (error === "invalid_client" || error === "unauthorized_client") {
    return "invalid_client";
  }
  return "unknown";
}

const OAuthErrorSchema = z.object({ error: z.string() });

async function oauthError(res: Response): Promise<string | null> {
  try {
    const parsed = OAuthErrorSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.error : null;
  } catch {
    return null;
  }
}

function form(values: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(values).toString(),
  };
}

/** Does Apple accept this client secret for this client_id? (APPLE_PROBE_CODE; never a real code.) */
export async function probeAppleClientSecret(
  input: { clientId: string; clientSecret: string; redirectUri?: string },
  fetchImpl: AppleFetch = fetch,
): Promise<AppleSecretProbeResult> {
  try {
    const res = await fetchImpl(
      APPLE_TOKEN_URL,
      form({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        code: APPLE_PROBE_CODE,
        grant_type: "authorization_code",
        // A phone's code has no redirect_uri; a web one does.
        ...(input.redirectUri ? { redirect_uri: input.redirectUri } : null),
      }),
    );
    return classifyAppleTokenError(await oauthError(res));
  } catch {
    return "unknown";
  }
}

/**
 * Does Apple accept a client secret for an app's bundle ID? `valid`: Sign in with Apple is on for
 * its App ID and it is grouped with the key's primary App ID. `invalid_client`: it isn't (or the
 * key is wrong). Same Apple-shaped code as the setup probe, and no redirect_uri, like a phone's.
 */
export async function probeAppleBundleId(
  key: AppleKey,
  bundleId: string,
  deps: { fetch?: AppleFetch; now?: number } = {},
): Promise<AppleSecretProbeResult | "bad_key"> {
  try {
    const minted = await createAppleClientSecret(key, bundleId, { now: deps.now, ttlSeconds: 300 });
    return await probeAppleClientSecret(
      { clientId: bundleId, clientSecret: minted.token },
      deps.fetch,
    );
  } catch {
    return "bad_key";
  }
}

/** The authorize URL Better Auth's Apple provider builds, minus state it would remember. */
export function appleAuthorizeProbeUrl(clientId: string, redirectUri: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code id_token",
    response_mode: "form_post",
    scope: "name email",
    state: "remy-id-setup-probe",
  });
  return `${APPLE_AUTHORIZE_URL}?${params.toString()}`;
}

const BootArgsSchema = z.object({
  direct: z
    .object({
      errorCode: z.string().optional(),
      errorMessage: z.string().optional(),
    })
    .optional(),
});

/** Reads the error Apple's authorize page carries in its boot data (see above). */
export function classifyAppleAuthorize(html: string): {
  result: AppleAuthorizeProbeResult;
  message: string | null;
} {
  const boot = html.match(/<script[^>]*class="boot_args"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  let code: string | null = null;
  let message: string | null = null;
  if (boot) {
    try {
      const parsed = BootArgsSchema.safeParse(JSON.parse(boot));
      code = parsed.success ? (parsed.data.direct?.errorCode ?? null) : null;
      message = parsed.success ? (parsed.data.direct?.errorMessage ?? null) : null;
    } catch {
      return { result: "unknown", message: null };
    }
  } else if (html.includes("invalid_client")) {
    code = "invalid_client";
  }
  if (!code && !message) {
    return { result: "accepted", message: null };
  }
  if (code === "invalid_client") {
    return { result: "invalid_client", message };
  }
  if (message && /redirect/i.test(message)) {
    return { result: "redirect_uri_mismatch", message };
  }
  return { result: "unknown", message: message ?? code };
}

/** Can Apple start sign-in for this Services ID and return URL? Network failure → "unknown". */
export async function probeAppleAuthorize(
  clientId: string,
  redirectUri: string,
  fetchImpl: AppleFetch = fetch,
): Promise<{ result: AppleAuthorizeProbeResult; message: string | null }> {
  try {
    const res = await fetchImpl(appleAuthorizeProbeUrl(clientId, redirectUri), {
      redirect: "follow",
    });
    return classifyAppleAuthorize(await res.text());
  } catch {
    return { result: "unknown", message: null };
  }
}

export function appleAuthorizeWarning(
  result: AppleAuthorizeProbeResult,
  message: string | null = null,
): string | null {
  if (result === "invalid_client") {
    return "Apple does not recognise this Services ID (invalid_client): it was removed, Sign in with Apple is not ticked for it, or it belongs to another team.";
  }
  if (result === "redirect_uri_mismatch") {
    return `Apple rejects the return URL${message ? ` ("${message}")` : ""}: add Remy ID's return URLs to the Services ID's Sign in with Apple settings.`;
  }
  if (result === "unknown") {
    return `Apple returned an error for the sign-in request${message ? ` ("${message}")` : ""}; open the Services ID in Apple Developer and check its settings.`;
  }
  return null;
}

export function appleSecretWarning(result: AppleSecretProbeResult | "bad_key"): string | null {
  if (result === "invalid_client") {
    return "Apple rejects the client secret (invalid_client): the key was revoked, or the Team ID, Key ID or Services ID doesn't match it. Import the org account's values again.";
  }
  if (result === "bad_key") {
    return "The Apple key can't sign a client secret: import the AuthKey_<KEY_ID>.p8 file again.";
  }
  if (result === "unknown") {
    return "Apple's token endpoint gave an unexpected answer; try again, then check the key in Apple Developer.";
  }
  return null;
}

export interface AppleProbe {
  authorize: AppleAuthorizeProbeResult;
  /** Apple's message on the authorize page, if any. */
  authorizeMessage: string | null;
  secret: AppleSecretProbeResult | "bad_key";
  /** The first problem (local format problems first), or null when Apple accepts everything. */
  warning: string | null;
}

/**
 * Both probes: can Apple start sign-in (Services ID + return URL), and will the callback work
 * (client secret from the key, Team ID, Key ID)? Settings with format problems aren't sent.
 */
export async function probeAppleSetup(
  input: { settings: AppleSettings; redirectUri: string; now?: number },
  deps: { fetch?: AppleFetch } = {},
): Promise<AppleProbe> {
  const fetchImpl = deps.fetch ?? fetch;
  const { settings } = input;
  const problems = appleSettingsProblems(settings);
  const secretProbe = async (): Promise<AppleSecretProbeResult | "bad_key"> => {
    if (problems.length > 0) {
      return "bad_key";
    }
    try {
      const minted = await createAppleClientSecret(settings, settings.servicesId, {
        now: input.now,
        ttlSeconds: 300,
      });
      return await probeAppleClientSecret(
        {
          clientId: settings.servicesId,
          clientSecret: minted.token,
          redirectUri: input.redirectUri,
        },
        fetchImpl,
      );
    } catch {
      return "bad_key";
    }
  };
  const [authorize, secret] = await Promise.all([
    isAppleIdentifier(settings.servicesId)
      ? probeAppleAuthorize(settings.servicesId, input.redirectUri, fetchImpl)
      : Promise.resolve({ result: "invalid_client" as const, message: null }),
    secretProbe(),
  ]);
  const warning =
    (problems.length > 0 ? problems.join(" ") : null) ??
    appleAuthorizeWarning(authorize.result, authorize.message) ??
    appleSecretWarning(secret);
  return { authorize: authorize.result, authorizeMessage: authorize.message, secret, warning };
}

/**
 * After setup.remove's console steps: true once Apple refuses the Services ID at the authorize URL
 * (removed, or Sign in with Apple unticked) and no longer accepts a secret from the key (revoked).
 * Without the key (already removed from the vault) only the first half can be checked.
 */
export async function probeAppleClientGone(
  input: { servicesId: string; redirectUri: string; key: AppleKey | null; now?: number },
  deps: { fetch?: AppleFetch } = {},
): Promise<{
  gone: boolean;
  authorize: AppleAuthorizeProbeResult;
  secret: AppleSecretProbeResult | "bad_key" | null;
}> {
  const fetchImpl = deps.fetch ?? fetch;
  const authorize = await probeAppleAuthorize(input.servicesId, input.redirectUri, fetchImpl);
  let secret: AppleSecretProbeResult | "bad_key" | null = null;
  if (input.key) {
    try {
      const minted = await createAppleClientSecret(input.key, input.servicesId, {
        now: input.now,
        ttlSeconds: 300,
      });
      secret = await probeAppleClientSecret(
        { clientId: input.servicesId, clientSecret: minted.token, redirectUri: input.redirectUri },
        fetchImpl,
      );
    } catch {
      secret = "bad_key";
    }
  }
  return {
    gone: authorize.result === "invalid_client" && secret !== "valid",
    authorize: authorize.result,
    secret,
  };
}

// ── Revoking tokens ──────────────────────────────────────────────────────────────
// Apple requires apps that offer account deletion to revoke the person's Sign in with Apple tokens
// (https://appleid.apple.com/auth/revoke), which also removes Remy ID from "Sign in with Apple"
// in their Apple Account settings.
//
// What Better Auth keeps (1.7.31, `account` table, providerId "apple"): after the web flow
// (/api/auth/callback/apple) it stores Apple's access_token (lives an hour), refresh_token (no
// expiry; Apple can still invalidate it) and id_token. After a phone's native button
// (POST /sign-in/social with idToken) it stores the id_token and an access token only if the app
// sent one: the refresh token in that request body is dropped. So: revoke the refresh token when
// there is one, else the access token (useless once expired), else there is nothing Apple can
// revoke (the native app should send its authorization code so Remy ID can exchange it; see
// plans/mobile-sign-in.md). Tokens are plaintext unless `account.encryptOAuthTokens` is on, in
// which case Better Auth encrypted them with BETTER_AUTH_SECRET; both are read here.
// The client_id that obtained the tokens is the stored id_token's `aud` (the Services ID for web
// sign-in, a bundle ID for a phone); Apple only revokes with that client_id and a secret for it.
//
// Apple answers 200 for a token it doesn't know, whatever the client secret (seen 2026-12-23), so
// a 200 is not proof the secret is right: the setup probe is.

export class AppleRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(`Apple refused the request (${code}, HTTP ${status})`);
    this.name = "AppleRequestError";
  }
}

export type AppleTokenTypeHint = "refresh_token" | "access_token";

export async function revokeAppleToken(
  input: {
    clientId: string;
    clientSecret: string;
    token: string;
    tokenTypeHint: AppleTokenTypeHint;
  },
  fetchImpl: AppleFetch = fetch,
): Promise<void> {
  const res = await fetchImpl(
    APPLE_REVOKE_URL,
    form({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      token: input.token,
      token_type_hint: input.tokenTypeHint,
    }),
  );
  if (!res.ok) {
    throw new AppleRequestError((await oauthError(res)) ?? "unknown_error", res.status);
  }
}

const AudienceSchema = z.object({ aud: z.union([z.string(), z.array(z.string())]) });

/** The `aud` of a stored id_token, unverified (it was verified when it was stored). */
export function idTokenAudience(idToken: string | null | undefined): string | null {
  const payload = idToken?.split(".")[1];
  const parsed = payload ? decodeSegment(payload, AudienceSchema) : null;
  if (!parsed) {
    return null;
  }
  const aud = parsed.aud;
  return (Array.isArray(aud) ? aud[0] : aud) || null;
}

function looksEncrypted(token: string): boolean {
  return token.startsWith("$ba$") || (token.length % 2 === 0 && /^[0-9a-f]+$/i.test(token));
}

/** A token as Better Auth stored it: decrypted when `encryptOAuthTokens` encrypted it. */
async function storedToken(value: string | null, authSecret: string): Promise<string | null> {
  const token = value?.trim();
  if (!token) {
    return null;
  }
  if (!authSecret || !looksEncrypted(token)) {
    return token;
  }
  try {
    return await symmetricDecrypt({ key: authSecret, data: token });
  } catch {
    return token;
  }
}

export interface AppleRevokeResult {
  /** Apple accounts whose token Apple was asked to revoke. */
  revoked: number;
  /** Apple accounts with no token Apple could revoke (a native sign-in that kept none). */
  skipped: number;
}

/** One token Apple did not revoke: what the retry queue (src/lib/provider-revocations.ts) keeps. */
export interface AppleRevokeFailure {
  clientId: string;
  token: string;
  tokenTypeHint: AppleTokenTypeHint;
  error: string;
}

export interface AppleRevokeDeps {
  fetch?: AppleFetch;
  now?: number;
  /** Settings to use instead of the env's (tests). */
  settings?: AppleSettings;
  /**
   * Called for each token Apple did not revoke, before revokeAppleForUser throws: the delete path
   * queues it for the cron's retries (the purge then deletes the rows the token came from).
   */
  onFailure?: (failure: AppleRevokeFailure) => Promise<void>;
  /**
   * Only one Apple link (account.methods.disconnect): that `account` row's token, and the apps'
   * per-client tokens (`apple_grant`) only when `grants` (it is the person's only Apple link: the
   * grants carry no Apple user id, so with two links they can't be told apart).
   */
  link?: { accountRowId: string; grants: boolean };
}

interface AppleAccountRow {
  accountId: string;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
}

/**
 * Tells Apple to revoke every Sign in with Apple token a person's `account` rows hold. Resolves
 * when Apple was told (or there was nothing to revoke); throws when Apple refused or isn't set up,
 * which identity-lifecycle records as "could not revoke Apple sign-in" and deletes anyway. The
 * delete path calls it through PROVIDER_REVOKERS (src/lib/provider-revokers.ts) BEFORE it removes
 * the rows.
 */
export async function revokeAppleForUser(
  db: D1DatabaseLike,
  userId: string,
  env?: unknown,
  deps: AppleRevokeDeps = {},
): Promise<AppleRevokeResult> {
  const res = await db
    .prepare(
      `SELECT accountId, accessToken, refreshToken, idToken FROM account
       WHERE userId = ?1 AND providerId = ?2 AND (?3 IS NULL OR id = ?3)`,
    )
    .bind(userId, APPLE_PROVIDER_ID, deps.link?.accountRowId ?? null)
    .all<AppleAccountRow>();
  const rows = res.results ?? [];
  const grants = !deps.link || deps.link.grants ? await appleGrantRows(db, userId) : [];
  if (rows.length === 0 && grants.length === 0) {
    return { revoked: 0, skipped: 0 };
  }
  const authSecret = readStringProp(env, "BETTER_AUTH_SECRET");
  // One revoke per token, with the client_id that obtained it.
  // (A token Apple refuses or can't be reached for goes to deps.onFailure, then this throws.)
  const targets = new Map<string, { clientId: string | null; hint: AppleTokenTypeHint }>();
  let skipped = 0;
  for (const row of rows) {
    const refresh = await storedToken(row.refreshToken, authSecret);
    const access = refresh ? null : await storedToken(row.accessToken, authSecret);
    const token = refresh ?? access;
    if (token) {
      targets.set(token, {
        clientId: idTokenAudience(row.idToken),
        hint: refresh ? "refresh_token" : "access_token",
      });
    } else if (!grants.length) {
      skipped++;
    }
  }
  for (const grant of grants) {
    const token = await storedToken(grant.refreshToken, authSecret);
    if (token) {
      targets.set(token, { clientId: grant.appleClientId, hint: "refresh_token" });
    }
  }
  if (targets.size === 0) {
    return { revoked: 0, skipped };
  }
  const settings = deps.settings ?? readAppleSettings(env);
  if (!settings) {
    throw new Error(
      `Sign in with Apple is not set up on this server (missing ${missingAppleSettings(env).join(", ")}), so Apple can't be asked to revoke.`,
    );
  }
  let revoked = 0;
  const failures: Array<string> = [];
  for (const [token, target] of targets) {
    const clientId = target.clientId ?? settings.servicesId;
    try {
      await revokeAppleToken(
        {
          clientId,
          clientSecret: await appleClientSecret(settings, clientId, deps.now),
          token,
          tokenTypeHint: target.hint,
        },
        deps.fetch,
      );
      revoked++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(message);
      await deps.onFailure?.({ clientId, token, tokenTypeHint: target.hint, error: message });
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join("; "));
  }
  return { revoked, skipped };
}

/**
 * The per-client Apple refresh tokens plans/mobile-sign-in.md keeps in `apple_grant (userId,
 * appleClientId, refreshToken, updatedAt)`: Better Auth's account row holds only the latest sign-in's
 * tokens, and the web and every app share one row (Apple's user id is team-wide). The
 * token-exchange grant writes them (src/lib/token-exchange.ts); the purge deletes them.
 */
async function appleGrantRows(
  db: D1DatabaseLike,
  userId: string,
): Promise<Array<{ appleClientId: string; refreshToken: string | null }>> {
  try {
    const res = await db
      .prepare("SELECT appleClientId, refreshToken FROM apple_grant WHERE userId = ?")
      .bind(userId)
      .all<{ appleClientId: string; refreshToken: string | null }>();
    return res.results ?? [];
  } catch {
    return [];
  }
}

// ── Apple's public keys ──────────────────────────────────────────────────────────
// Apple signs id_tokens and server-to-server notifications with RS256 keys published at
// https://appleid.apple.com/auth/keys, rotated now and then: cache them, and fetch again (at most
// once a minute) when a token names a kid we don't have.

export interface AppleJwks {
  /** Apple's public key with this kid, or null when Apple doesn't publish one. */
  key(kid: string): Promise<CryptoKey | null>;
}

const JwksSchema = z.object({
  keys: z.array(
    z.object({
      kty: z.string(),
      kid: z.string(),
      n: z.string().optional(),
      e: z.string().optional(),
      alg: z.string().optional(),
    }),
  ),
});

export const APPLE_JWKS_TTL_MS = 3_600_000;
export const APPLE_JWKS_REFETCH_MS = 60_000;

export function appleJwks(
  opts: { fetch?: AppleFetch; now?: () => number; ttlMs?: number } = {},
): AppleJwks {
  // The global fetch is looked up per call, so a test's stub (or a later polyfill) is used.
  const fetchImpl: AppleFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? APPLE_JWKS_TTL_MS;
  let keys = new Map<string, Promise<CryptoKey>>();
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let loading: Promise<void> | null = null;

  async function load(): Promise<void> {
    const res = await fetchImpl(APPLE_KEYS_URL, { headers: { accept: "application/json" } });
    const parsed = JwksSchema.safeParse(res.ok ? await res.json() : null);
    if (!parsed.success) {
      throw new Error(`Apple's key set could not be read (HTTP ${res.status})`);
    }
    const next = new Map<string, Promise<CryptoKey>>();
    for (const jwk of parsed.data.keys) {
      if (jwk.kty === "RSA" && jwk.n && jwk.e && (jwk.alg ?? "RS256") === "RS256") {
        next.set(
          jwk.kid,
          crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e }, RS256, false, [
            "verify",
          ]),
        );
      }
    }
    keys = next;
    fetchedAt = now();
  }

  async function refresh(): Promise<void> {
    loading ??= load().finally(() => {
      loading = null;
    });
    await loading;
  }

  return {
    async key(kid) {
      const age = now() - fetchedAt;
      if (age > ttl || (!keys.has(kid) && age > APPLE_JWKS_REFETCH_MS)) {
        await refresh();
      }
      const key = keys.get(kid);
      return key ? key.catch(() => null) : null;
    },
  };
}

let sharedJwks: AppleJwks | null = null;

/** The isolate's Apple key set over the real fetch. */
export function sharedAppleJwks(): AppleJwks {
  sharedJwks ??= appleJwks();
  return sharedJwks;
}

// ── Server-to-server notifications ───────────────────────────────────────────────
// Apple POSTs {"payload": "<JWT>"} to the endpoint registered with the Services ID / App ID
// ("Server-to-Server Notification Endpoint"). The JWT is RS256, signed with one of Apple's keys,
// iss https://appleid.apple.com, aud = the client_id it's about, iat, jti, and `events`: a JSON
// STRING (an object is accepted too) such as
//   {"type":"consent-revoked","sub":"001234.abcd….0123","event_time":1798012345}
// with `email` and `is_private_email` ("true"/"false") on the email events.

export const APPLE_NOTIFICATION_TYPES = [
  "email-disabled",
  "email-enabled",
  "consent-revoked",
  "account-delete",
] as const;
export type AppleNotificationType = (typeof APPLE_NOTIFICATION_TYPES)[number];

export interface AppleNotification {
  /** Apple's id for this notification (replays are refused by it). */
  jti: string;
  type: AppleNotificationType;
  /** The Apple user id: `account.accountId` of the person's Apple link (team-scoped). */
  sub: string;
  /** The client_id it's about (the Services ID or a bundle ID). */
  audience: string;
  email: string | null;
  isPrivateEmail: boolean | null;
  /** When it happened (ms); the JWT's iat when Apple didn't say. */
  eventTime: number;
  /** The JWT's iat (ms). */
  issuedAt: number;
}

export type AppleNotificationFailure =
  | "malformed"
  | "unsupported_alg"
  | "unknown_kid"
  | "bad_signature"
  | "wrong_issuer"
  | "wrong_audience"
  | "issued_in_future"
  | "too_old"
  | "replayed"
  | "unsupported_event";

export type AppleNotificationResult =
  | { ok: true; event: AppleNotification }
  | { ok: false; reason: AppleNotificationFailure; detail: string };

/** Remembers notification ids so a replayed one is refused. */
export interface AppleReplayStore {
  /** True the first time `jti` is seen, false for a replay. */
  remember(jti: string, issuedAt: number): Promise<boolean>;
}

/** How far in the future an iat may be (clock differences). */
export const APPLE_NOTICE_SKEW_SECONDS = 300;
/** Older notices are refused, so the replay store only needs to remember this long. */
export const APPLE_NOTICE_MAX_AGE_SECONDS = 7 * 86_400;

const HeaderSchema = z.object({ alg: z.string(), kid: z.string().optional() });
const NoticeClaimsSchema = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  iat: z.number(),
  jti: z.string().min(1),
  events: z.union([z.string(), z.record(z.string(), z.unknown())]),
});
const NoticeEventSchema = z.object({
  type: z.string(),
  sub: z.string().min(1),
  email: z.string().optional(),
  is_private_email: z.union([z.boolean(), z.string()]).optional(),
  event_time: z.number().optional(),
});
const NoticeBodySchema = z.object({ payload: z.string().min(1) });

function fail(reason: AppleNotificationFailure, detail: string): AppleNotificationResult {
  return { ok: false, reason, detail };
}

/**
 * Apple's notification type, by its documented name. Apple's pages and WWDC22 spell the deletion
 * event both "account-delete" and "account-deleted"; both are taken.
 */
function notificationType(value: string): AppleNotificationType | null {
  if (value === "account-deleted") {
    return "account-delete";
  }
  return APPLE_NOTIFICATION_TYPES.find((type) => type === value) ?? null;
}

/** The JWT from Apple's POST body ({"payload": "…"}), given the body as text or parsed. */
export function appleNotificationJwt(body: unknown): string | null {
  if (typeof body === "string") {
    return parseJsonWith(body, NoticeBodySchema)?.payload ?? null;
  }
  const parsed = NoticeBodySchema.safeParse(body);
  return parsed.success ? parsed.data.payload : null;
}

/**
 * Verifies one Apple notification and returns it typed. Order: shape, alg (RS256 only), Apple's
 * key by kid, signature, iss, aud (one of `audiences`: the Services ID and every app's bundle
 * ID), iat (not ahead by more than the skew, not older than the max age), the event, and last the
 * replay check, so only genuine notices are remembered.
 */
export async function verifyAppleNotification(
  body: unknown,
  opts: {
    audiences: ReadonlyArray<string>;
    jwks?: AppleJwks;
    replay?: AppleReplayStore;
    now?: number;
  },
): Promise<AppleNotificationResult> {
  const jwt = appleNotificationJwt(body);
  const parts = jwt?.split(".") ?? [];
  if (parts.length !== 3) {
    return fail("malformed", 'Expected {"payload": "<JWT>"} from Apple.');
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  const header = decodeSegment(headerPart, HeaderSchema);
  if (!header) {
    return fail("malformed", "The JWT header is not valid.");
  }
  if (header.alg !== "RS256") {
    return fail("unsupported_alg", `Apple signs with RS256, not ${header.alg}.`);
  }
  const kid = header.kid ?? "";
  const key = kid ? await (opts.jwks ?? sharedAppleJwks()).key(kid) : null;
  if (!key) {
    return fail("unknown_kid", `Apple publishes no key with kid "${kid}".`);
  }
  const signature = base64urlDecode(signaturePart);
  const verified =
    signature !== null &&
    (await crypto.subtle.verify(
      RS256,
      key,
      signature,
      utf8.encode(`${headerPart}.${payloadPart}`),
    ));
  if (!verified) {
    return fail("bad_signature", "The signature does not verify with Apple's key.");
  }
  const claims = decodeSegment(payloadPart, NoticeClaimsSchema);
  if (!claims) {
    return fail("malformed", "The JWT claims are not an Apple notification.");
  }
  const { iss, aud, iat, jti, events } = claims;
  if (iss !== APPLE_ISSUER) {
    return fail("wrong_issuer", `Issued by ${iss}, not ${APPLE_ISSUER}.`);
  }
  const audiences = Array.isArray(aud) ? aud : [aud];
  const audience = audiences.find((candidate) => opts.audiences.includes(candidate));
  if (!audience) {
    return fail("wrong_audience", `For ${audiences.join(", ")}, not one of Remy ID's client IDs.`);
  }
  const nowSeconds = (opts.now ?? Date.now()) / 1000;
  if (iat > nowSeconds + APPLE_NOTICE_SKEW_SECONDS) {
    return fail("issued_in_future", "Issued in the future (clock difference too large).");
  }
  if (iat < nowSeconds - APPLE_NOTICE_MAX_AGE_SECONDS) {
    return fail("too_old", `Issued more than ${APPLE_NOTICE_MAX_AGE_SECONDS / 86_400} days ago.`);
  }
  const parsedEvent = NoticeEventSchema.safeParse(events);
  const event =
    typeof events === "string"
      ? parseJsonWith(events, NoticeEventSchema)
      : parsedEvent.success
        ? parsedEvent.data
        : null;
  if (!event) {
    return fail("malformed", "The events claim is not an Apple event.");
  }
  if (opts.replay && !(await opts.replay.remember(jti, iat * 1000))) {
    return fail("replayed", `Notification ${jti} was already handled.`);
  }
  const { sub, email, is_private_email: privateEmail, event_time: eventTime } = event;
  const type = notificationType(event.type);
  if (!type) {
    return fail("unsupported_event", `Event type "${event.type}" is not one Remy ID handles.`);
  }
  return {
    ok: true,
    event: {
      jti,
      type,
      sub,
      audience,
      email: email ?? null,
      isPrivateEmail:
        privateEmail === undefined ? null : privateEmail === true || privateEmail === "true",
      // Apple documents seconds; tolerate milliseconds.
      eventTime:
        eventTime === undefined ? iat * 1000 : eventTime > 1e12 ? eventTime : eventTime * 1000,
      issuedAt: iat * 1000,
    },
  };
}

const CREATE_APPLE_NOTICE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS apple_notice (
  jti TEXT PRIMARY KEY NOT NULL,
  issuedAt INTEGER NOT NULL,
  receivedAt INTEGER NOT NULL
)`;

/**
 * Replay store in D1 (`apple_notice`, created on first use like runtime_setting). Ids older than
 * the max age (plus a day) are pruned as new ones arrive: verifyAppleNotification refuses those
 * notices on age alone.
 */
export function d1AppleReplayStore(
  db: D1DatabaseLike,
  now: () => number = Date.now,
): AppleReplayStore {
  let ready: Promise<unknown> | null = null;
  return {
    async remember(jti, issuedAt) {
      ready ??= db.prepare(CREATE_APPLE_NOTICE_TABLE_SQL).all();
      await ready;
      const at = now();
      await db
        .prepare("DELETE FROM apple_notice WHERE receivedAt < ?")
        .bind(at - (APPLE_NOTICE_MAX_AGE_SECONDS + 86_400) * 1000)
        .run();
      const inserted = await db
        .prepare(
          "INSERT INTO apple_notice (jti, issuedAt, receivedAt) VALUES (?, ?, ?) ON CONFLICT(jti) DO NOTHING RETURNING jti",
        )
        .bind(jti, issuedAt, at)
        .all<{ jti: string }>();
      return (inserted.results?.length ?? 0) > 0;
    },
  };
}

// ── What Remy ID does about a notification ───────────────────────────────────────

export function isApplePrivateRelayEmail(email: string | null | undefined): boolean {
  return Boolean(email?.trim().toLowerCase().endsWith(`@${APPLE_PRIVATE_RELAY_DOMAIN}`));
}

/** The Remy ID an Apple notification is about, as the endpoint finds it by `account.accountId`. */
export interface AppleNoticeSubject {
  userId: string;
  email: string;
  /** ADMIN_EMAILS: never disabled or deleted by a notice (identity-lifecycle refuses it anyway). */
  isAdmin: boolean;
  /** Other sign-in providers linked to the identity (Google…), not counting Apple. */
  otherProviders: number;
}

export interface AppleNoticePlan {
  /** Delete the Apple `account` row (the link), keeping the identity. */
  unlink: boolean;
  /** Sign the person out of Remy ID (users.revokeSessions). */
  signOut: boolean;
  /**
   * Disable the identity through identity-lifecycle (system actor; apps get account-disabled).
   * Never delete: that is an admin's decision (users.delete, which needs it disabled first).
   */
  disableIdentity: boolean;
  /** One sentence for the audit log. */
  detail: string;
}

/**
 * The decision (plans/mobile-sign-in.md, "Apple notifications"):
 * - email-disabled / email-enabled: the person turned forwarding from their private relay address
 *   off or on. Nothing to change in the identity; audited, because codes sent to a relay address
 *   stop arriving while it's off.
 * - consent-revoked: they stopped using Sign in with Apple with Remy ID. Apple says treat it as a
 *   sign-out: unlink Apple and end their Remy ID sessions. The identity stays (signing in with
 *   Apple again links it again; the Apple user id is stable within the team).
 * - account-delete: their Apple Account is gone. Unlink and sign out. If Apple was the only way in
 *   (a private relay address, which dies with the Apple Account, and no other provider), nobody
 *   can sign in to the identity any more, so it is also DISABLED (apps get account-disabled and
 *   can stop serving it). Not deleted: deleting is irreversible and deletes the person's data in
 *   every Remy app, and the owner hasn't decided it (plans/mobile-sign-in.md, open question 3); an
 *   admin can delete it from /admin/users, and switching this to delete is one line. An identity
 *   with a real address stays enabled: email codes still reach its owner. ADMIN_EMAILS are never
 *   disabled (identity-lifecycle refuses it anyway).
 */
export function planAppleNotice(
  type: AppleNotificationType,
  subject: AppleNoticeSubject | null,
): AppleNoticePlan {
  const nothing = { unlink: false, signOut: false, disableIdentity: false };
  if (!subject) {
    return { ...nothing, detail: `Apple ${type}: no Remy ID is linked to this Apple user` };
  }
  if (type === "email-disabled" || type === "email-enabled") {
    return {
      ...nothing,
      detail:
        type === "email-disabled"
          ? `Apple stopped forwarding email from ${subject.email}: sign-in codes sent there won't arrive`
          : `Apple forwards email from ${subject.email} again`,
    };
  }
  if (type === "consent-revoked") {
    return {
      unlink: true,
      signOut: true,
      disableIdentity: false,
      detail: `${subject.email} stopped using Sign in with Apple with Remy ID: unlinked Apple and signed out`,
    };
  }
  const reachable = !isApplePrivateRelayEmail(subject.email) || subject.otherProviders > 0;
  if (reachable || subject.isAdmin) {
    return {
      unlink: true,
      signOut: true,
      disableIdentity: false,
      detail: `${subject.email} deleted their Apple Account: unlinked Apple and signed out; the Remy ID stays (${subject.isAdmin ? "a staff address" : "still reachable by email code"})`,
    };
  }
  return {
    unlink: true,
    signOut: true,
    disableIdentity: true,
    detail: `${subject.email} deleted their Apple Account, the only way into this Remy ID: unlinked Apple, signed out and disabled it (an admin can delete it)`,
  };
}
