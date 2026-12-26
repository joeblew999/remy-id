// Checking an ID token Apple or Google signed, for the token-exchange grant
// (src/lib/token-exchange.ts, plans/mobile-sign-in.md "Checks, in order", step 5). Workers-compatible:
// Web Crypto and fetch only. The key set is fetched through an injectable fetch, so tests run
// against the fakes (tests/_fake-apple.ts, tests/_fake-google.ts) and local dev against
// `bun run fake:providers` (src/lib/dev-providers.ts), never the network.
//
// Only RS256: both providers sign with it, and the algorithm comes from here, never from the token.
import { z } from "zod";

export type ProviderFetch = (input: string, init?: RequestInit) => Promise<Response>;

export const APPLE_ID_TOKEN_ISSUER = "https://appleid.apple.com";
/** Google writes either spelling (https://developers.google.com/identity/openid-connect/openid-connect). */
export const GOOGLE_ID_TOKEN_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";

/** Clock difference allowed on exp and iat (the same as Better Auth's own ID token checks). */
export const ID_TOKEN_SKEW_SECONDS = 30;
/** A subject token older than this is refused, whatever its exp says. */
export const ID_TOKEN_MAX_AGE_SECONDS = 600;

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

/** One provider's signing keys, by kid. */
export interface ProviderJwks {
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

const JWKS_TTL_MS = 3_600_000;
const JWKS_REFETCH_MS = 60_000;

/**
 * A provider's key set at `url`, cached for an hour and fetched again (at most once a minute) when
 * a token names a kid it doesn't have: both providers rotate their keys now and then.
 */
export function providerJwks(
  url: string,
  opts: { fetch?: ProviderFetch; now?: () => number } = {},
): ProviderJwks {
  // Looked up per call, so a test's stub of the global fetch is used.
  const fetchImpl: ProviderFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? Date.now;
  let keys = new Map<string, CryptoKey>();
  let fetchedAt = Number.NEGATIVE_INFINITY;

  async function load(): Promise<void> {
    const res = await fetchImpl(url, { headers: { accept: "application/json" } });
    const parsed = JwksSchema.safeParse(res.ok ? await res.json() : null);
    if (!parsed.success) {
      throw new Error(`The key set at ${url} could not be read (HTTP ${res.status})`);
    }
    const next = new Map<string, CryptoKey>();
    for (const jwk of parsed.data.keys) {
      if (jwk.kty === "RSA" && jwk.n && jwk.e && (jwk.alg ?? "RS256") === "RS256") {
        try {
          const imported = await crypto.subtle.importKey(
            "jwk",
            { kty: "RSA", n: jwk.n, e: jwk.e },
            RS256,
            false,
            ["verify"],
          );
          next.set(jwk.kid, imported);
        } catch {
          // Skip malformed key entries without failing the whole key set.
        }
      }
    }
    keys = next;
    fetchedAt = now();
  }

  return {
    async key(kid) {
      const age = now() - fetchedAt;
      if (age > JWKS_TTL_MS || (!keys.has(kid) && age > JWKS_REFETCH_MS)) {
        // Run fetch in the current request's I/O context (never share in-flight fetch promises across Worker requests).
        await load();
      }
      return keys.get(kid) ?? null;
    },
  };
}

export type IdTokenFailure =
  | "malformed"
  | "unsupported_alg"
  | "unknown_kid"
  | "bad_signature"
  | "wrong_issuer"
  | "wrong_audience"
  | "expired"
  | "issued_in_future"
  | "too_old";

export type IdTokenResult =
  | { ok: true; claims: IdTokenClaims; audience: string }
  | { ok: false; reason: IdTokenFailure; detail: string };

const HeaderSchema = z.object({ alg: z.string(), kid: z.string().optional() });
const ClaimsSchema = z
  .object({
    iss: z.string().min(1),
    sub: z.string().min(1),
    aud: z.union([z.string().min(1), z.array(z.string()).min(1)]),
    exp: z.number(),
    iat: z.number(),
  })
  .catchall(z.json());

/** A verified token's claims: the registered ones typed, the rest as JSON. */
export type IdTokenClaims = z.infer<typeof ClaimsSchema>;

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

function decodeSegment<S extends z.ZodType>(segment: string, schema: S): z.infer<S> | null {
  const bytes = base64urlDecode(segment);
  if (!bytes) {
    return null;
  }
  try {
    const parsed = schema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The token's `iss`, unverified: only to pick which provider's checks to run. */
export function unverifiedIssuer(token: string): string | null {
  const payload = token.split(".")[1];
  return payload ? (decodeSegment(payload, z.object({ iss: z.string() }))?.iss ?? null) : null;
}

function fail(reason: IdTokenFailure, detail: string): IdTokenResult {
  return { ok: false, reason, detail };
}

/**
 * Verifies an ID token: RS256 signature with the provider's key by kid, `iss` one of `issuers`,
 * `aud` one of `audiences` (pinned per app by the caller), `exp` not passed and `iat` neither in
 * the future nor older than `maxAgeSeconds` (both with ID_TOKEN_SKEW_SECONDS). Claims the caller
 * cares about (nonce, azp, email_verified) are left to the caller.
 */
export async function verifyProviderIdToken(
  token: string,
  opts: {
    issuers: ReadonlyArray<string>;
    audiences: ReadonlyArray<string>;
    jwks: ProviderJwks;
    now?: number;
    maxAgeSeconds?: number;
  },
): Promise<IdTokenResult> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return fail("malformed", "not a JWT");
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  const header = decodeSegment(headerPart, HeaderSchema);
  if (!header) {
    return fail("malformed", "the JWT header is not valid");
  }
  if (header.alg !== "RS256") {
    return fail("unsupported_alg", `signed with ${header.alg}, not RS256`);
  }
  const key = header.kid ? await opts.jwks.key(header.kid) : null;
  if (!key) {
    return fail("unknown_kid", `the provider publishes no key with kid "${header.kid ?? ""}"`);
  }
  const signature = base64urlDecode(signaturePart);
  const verified =
    signature !== null &&
    (await crypto.subtle.verify(
      RS256,
      key,
      signature,
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    ));
  if (!verified) {
    return fail("bad_signature", "the signature does not verify with the provider's key");
  }
  const claims = decodeSegment(payloadPart, ClaimsSchema);
  if (!claims) {
    return fail("malformed", "iss, sub, aud, exp or iat is missing");
  }
  if (!opts.issuers.includes(claims.iss)) {
    return fail("wrong_issuer", `issued by ${claims.iss}`);
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const audience = audiences.find((candidate) => opts.audiences.includes(candidate));
  if (!audience) {
    return fail("wrong_audience", `for ${audiences.join(", ")}, not this app`);
  }
  const now = (opts.now ?? Date.now()) / 1000;
  if (claims.exp + ID_TOKEN_SKEW_SECONDS < now) {
    return fail("expired", "the token has expired");
  }
  if (claims.iat - ID_TOKEN_SKEW_SECONDS > now) {
    return fail("issued_in_future", "issued in the future");
  }
  const maxAge = opts.maxAgeSeconds ?? ID_TOKEN_MAX_AGE_SECONDS;
  if (claims.iat + maxAge + ID_TOKEN_SKEW_SECONDS < now) {
    return fail("too_old", `issued more than ${maxAge / 60} minutes ago`);
  }
  return { ok: true, claims, audience };
}

/** hex(SHA-256(value)): what the app gave the provider as its nonce. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
