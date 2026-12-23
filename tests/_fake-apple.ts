// A fake Apple for tests: the org team's Sign in with Apple key (.p8) and Team ID, Services IDs and
// App IDs with their return URLs, and appleid.apple.com's own RS256 keys, JWKS, authorize page,
// token endpoint, revoke endpoint and server-to-server notifications. Its `fetch` answers
// https://appleid.apple.com/* in memory and throws for anything else, so nothing reaches the
// network. Pass it wherever src/lib/apple.ts takes a fetch.
//
// Where its behaviour comes from:
// - Seen on the real Apple on 2026-12-23 with a made-up client (no account): a code that doesn't
//   look like Apple's gets invalid_grant before the client is checked, whatever the secret; an
//   Apple-shaped code with a secret from an unknown key, or no secret, gets invalid_client; an
//   unknown refresh token gets invalid_grant; revoking an unknown token answers 200 whatever the
//   secret; the authorize page answers 200 with the error in its boot_args JSON
//   ({"direct":{"errorMessage":"Invalid client.","errorCode":"invalid_client"}}).
// - Apple's documentation: client secret rules (ES256, kid, iss = Team ID, sub = client_id, aud,
//   exp at most 15,777,000 s after iat), token responses, notification shape (`events` as a JSON
//   string).
// - Assumed until day 7 (plans/mobile-sign-in.md): an Apple-shaped but unknown code with a VALID
//   secret gets invalid_grant; a return URL that isn't registered gets "Invalid web redirect url."
//   on the authorize page; Apple tolerates no iat in the future (the strictest choice).
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AppleFetch, AppleNotificationType, AppleSettings } from "../src/lib/apple";

export const FAKE_APPLE_ORIGIN = "https://appleid.apple.com";
const MAX_SECRET_SECONDS = 15_777_000;

const EC_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ES256 = { name: "ECDSA", hash: "SHA-256" } as const;
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

const b64url = (bytes: ArrayBuffer | Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? bytes : new Uint8Array(bytes)).toString("base64url");
const fromB64url = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));
const json = (value: unknown) => b64url(JSON.stringify(value));

const SegmentSchema = z.record(z.string(), z.json());
type Segment = z.infer<typeof SegmentSchema>;

function parseSegment(segment: string | undefined): Segment | null {
  if (!segment) {
    return null;
  }
  try {
    const parsed = SegmentSchema.safeParse(
      JSON.parse(Buffer.from(segment, "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function tenChars(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  return Array.from(randomBytes(10), (b) => alphabet[b % alphabet.length]).join("");
}

/** An authorization code shaped like Apple's: c<32 hex>.0.<4 letters>.<22 base64url>. */
function appleShapedCode(): string {
  const letters = Array.from(randomBytes(4), (b) => "abcdefghijklmnopqrstuvwxyz"[b % 26]).join("");
  return `c${randomBytes(16).toString("hex")}.0.${letters}.${randomBytes(16).toString("base64url").slice(0, 22)}`;
}

const APPLE_SHAPED_CODE = /^c[0-9a-f]{32}\.\d\.[a-z]{4}\.[A-Za-z0-9_-]{22}$/;

function toPem(der: ArrayBuffer): string {
  const lines =
    Buffer.from(der)
      .toString("base64")
      .match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

/** A Sign in with Apple key as Apple hands it over: the .p8 once, the public half kept by Apple. */
export interface FakeAppleKey {
  keyId: string;
  privateKeyPem: string;
  publicKey: CryptoKey;
  revoked: boolean;
}

export async function makeDeveloperKey(keyId = tenChars()): Promise<FakeAppleKey> {
  const pair = await crypto.subtle.generateKey(EC_P256, true, ["sign", "verify"]);
  const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  return { keyId, privateKeyPem: toPem(der), publicKey: pair.publicKey, revoked: false };
}

interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JsonWebKey;
}

async function makeSigningKey(kid = `fake-${randomUUID().slice(0, 8)}`): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey(
    { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk };
}

async function signRs256(key: SigningKey, header: object, claims: object): Promise<string> {
  const input = `${json({ alg: "RS256", ...header })}.${json(claims)}`;
  const sig = await crypto.subtle.sign(RS256, key.privateKey, new TextEncoder().encode(input));
  return `${input}.${b64url(sig)}`;
}

export interface FakeAppleClient {
  clientId: string;
  /** "services": a Services ID (web sign-in, return URLs); "app": an App ID (bundle ID). */
  kind: "services" | "app";
  returnUrls: Array<string>;
}

interface IssuedCode {
  clientId: string;
  redirectUri: string;
  sub: string;
  email: string;
  isPrivateEmail: boolean;
  nonce: string | null;
  used: boolean;
}

interface IssuedToken {
  clientId: string;
  sub: string;
  kind: "refresh_token" | "access_token";
  /** The refresh token an access token came from. */
  parent: string | null;
  revoked: boolean;
}

export interface FakeAppleCall {
  method: string;
  path: string;
  form: Record<string, string>;
}

export interface FakeNotificationInput {
  type: AppleNotificationType | (string & {});
  sub: string;
  aud: string;
  email?: string;
  isPrivateEmail?: boolean;
  /** Seconds since the epoch (default: the fake's now). */
  iat?: number;
  jti?: string;
  /** Sign with a key Apple doesn't publish, under this kid (default: Apple's current key). */
  forgeWithKid?: string;
  /** Put `events` in as an object instead of the JSON string Apple sends. */
  eventsAsObject?: boolean;
  /** Override claims (e.g. iss). */
  claims?: Record<string, string | number | boolean>;
  alg?: string;
}

export interface FakeApple {
  /** The org team's values, as the developer account shows them. */
  teamId: string;
  /** The first Sign in with Apple key on the team. */
  key: FakeAppleKey;
  /** Every key on the team (addKey adds more). */
  keys: Array<FakeAppleKey>;
  clients: Map<string, FakeAppleClient>;
  /** The fake's clock (ms); tests move it. */
  now: number;
  /** Every request the fake answered. */
  calls: Array<FakeAppleCall>;
  codes: Map<string, IssuedCode>;
  tokens: Map<string, IssuedToken>;
  fetch: AppleFetch;
  /** A stand-in for globalThis.fetch (Better Auth's own Apple calls): Apple goes to the fake. */
  asGlobalFetch(): (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  settings(servicesId?: string): AppleSettings;
  addKey(): Promise<FakeAppleKey>;
  revokeKey(keyId: string): void;
  registerClient(client: {
    clientId: string;
    kind?: "services" | "app";
    returnUrls?: Array<string>;
  }): void;
  removeClient(clientId: string): void;
  /** Apple publishes a new signing key (the old one stays published, like a rotation). */
  rotateSigningKey(options?: { dropOld?: boolean }): Promise<string>;
  /** What /auth/keys serves. */
  jwks(): { keys: Array<JsonWebKey & { kid: string; use: string; alg: string }> };
  /** A code as if the person had just signed in at Apple for `clientId`. */
  issueCode(input: {
    clientId: string;
    redirectUri: string;
    sub?: string;
    email?: string;
    isPrivateEmail?: boolean;
    nonce?: string;
  }): string;
  idToken(input: {
    aud: string;
    sub: string;
    email?: string;
    isPrivateEmail?: boolean;
    nonce?: string | null;
    iat?: number;
  }): Promise<string>;
  /** Apple's POST body ({"payload": jwt}) for a server-to-server notification. */
  notification(input: FakeNotificationInput): Promise<{ body: string; jwt: string; jti: string }>;
}

function error(status: number, code: string, description?: string): Response {
  return Response.json(
    description ? { error: code, error_description: description } : { error: code },
    { status },
  );
}

/** The authorize page Apple serves: 200 either way, the error in its boot data. */
function authorizePage(error: { code: string; message: string } | null): Response {
  const direct = error
    ? { urlContext: "", errorMessage: error.message, errorCode: error.code }
    : { urlContext: "" };
  const html = `<!DOCTYPE html><html><head><title>Sign in with Apple</title></head><body>
<script type="application/json" class="boot_args">
    ${JSON.stringify({ direct, additional: { formStyle: "eyebrow" } })}
</script>
</body></html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
}

export async function createFakeApple(
  opts: { servicesId?: string; returnUrls?: Array<string>; now?: number } = {},
): Promise<FakeApple> {
  const teamId = tenChars();
  const firstKey = await makeDeveloperKey();
  const signingKeys: Array<SigningKey> = [await makeSigningKey()];
  const servicesId = opts.servicesId ?? "net.example.remy-id";

  const fake: FakeApple = {
    teamId,
    key: firstKey,
    keys: [firstKey],
    clients: new Map(),
    now: opts.now ?? Date.now(),
    calls: [],
    codes: new Map(),
    tokens: new Map(),
    fetch: async (input, init) => handle(input, init),
    asGlobalFetch() {
      return async (input, init) => {
        if (typeof input === "string" || !("method" in input)) {
          return handle(String(input), init);
        }
        const body = input.method === "GET" ? undefined : await input.text();
        return handle(input.url, { method: input.method, headers: input.headers, body, ...init });
      };
    },
    settings(id = servicesId) {
      return {
        servicesId: id,
        teamId,
        keyId: firstKey.keyId,
        privateKeyPem: firstKey.privateKeyPem,
      };
    },
    async addKey() {
      const key = await makeDeveloperKey();
      fake.keys.push(key);
      return key;
    },
    revokeKey(keyId) {
      for (const key of fake.keys) {
        if (key.keyId === keyId) {
          key.revoked = true;
        }
      }
    },
    registerClient({ clientId, kind = "services", returnUrls = [] }) {
      fake.clients.set(clientId, { clientId, kind, returnUrls });
    },
    removeClient(clientId) {
      fake.clients.delete(clientId);
    },
    async rotateSigningKey({ dropOld = false } = {}) {
      const next = await makeSigningKey();
      if (dropOld) {
        signingKeys.length = 0;
      }
      signingKeys.unshift(next);
      return next.kid;
    },
    jwks() {
      return {
        keys: signingKeys.map((k) => ({
          kty: "RSA",
          kid: k.kid,
          use: "sig",
          alg: "RS256",
          n: k.jwk.n,
          e: k.jwk.e,
        })),
      };
    },
    issueCode({ clientId, redirectUri, sub, email, isPrivateEmail = false, nonce }) {
      const code = appleShapedCode();
      fake.codes.set(code, {
        clientId,
        redirectUri,
        sub: sub ?? `001234.${randomBytes(16).toString("hex")}.0123`,
        email: email ?? "person@example.com",
        isPrivateEmail,
        nonce: nonce ?? null,
        used: false,
      });
      return code;
    },
    async idToken({ aud, sub, email, isPrivateEmail = false, nonce = null, iat }) {
      const issuedAt = iat ?? Math.floor(fake.now / 1000);
      return signRs256(
        signingKeys[0],
        { kid: signingKeys[0].kid },
        {
          iss: FAKE_APPLE_ORIGIN,
          aud,
          exp: issuedAt + 600,
          iat: issuedAt,
          sub,
          ...(email
            ? {
                email,
                email_verified: true,
                is_private_email: isPrivateEmail,
              }
            : null),
          auth_time: issuedAt,
          nonce_supported: true,
          ...(nonce ? { nonce } : null),
        },
      );
    },
    async notification(input) {
      const iat = input.iat ?? Math.floor(fake.now / 1000);
      const jti = input.jti ?? randomUUID();
      const event = {
        type: input.type,
        sub: input.sub,
        ...(input.email !== undefined ? { email: input.email } : null),
        ...(input.isPrivateEmail !== undefined
          ? { is_private_email: String(input.isPrivateEmail) }
          : null),
        event_time: iat,
      };
      const claims = {
        iss: FAKE_APPLE_ORIGIN,
        aud: input.aud,
        iat,
        jti,
        events: input.eventsAsObject ? event : JSON.stringify(event),
        ...input.claims,
      };
      const key = input.forgeWithKid ? await makeSigningKey(input.forgeWithKid) : signingKeys[0];
      const header = { kid: key.kid, ...(input.alg ? { alg: input.alg } : null) };
      const jwt = await signRs256(key, header, claims);
      return { body: JSON.stringify({ payload: jwt }), jwt, jti };
    },
  };

  if (servicesId) {
    fake.registerClient({
      clientId: servicesId,
      kind: "services",
      returnUrls: opts.returnUrls ?? ["https://remy-id.example/api/auth/callback/apple"],
    });
  }

  /** null when the client secret is one Apple accepts for `clientId`, else why not. */
  async function clientSecretProblem(clientId: string, secret: string): Promise<string | null> {
    const [h, p, s] = secret.split(".");
    const header = parseSegment(h);
    const claims = parseSegment(p);
    if (!header || !claims || !s) {
      return "not a JWT";
    }
    if (header.alg !== "ES256") {
      return "alg is not ES256";
    }
    const key = fake.keys.find((k) => k.keyId === header.kid);
    if (!key) {
      return "unknown kid";
    }
    if (key.revoked) {
      return "key revoked";
    }
    if (claims.iss !== teamId) {
      return "iss is not the key's Team ID";
    }
    if (claims.aud !== FAKE_APPLE_ORIGIN) {
      return "wrong aud";
    }
    if (claims.sub !== clientId) {
      return "sub is not the client_id";
    }
    const now = Math.floor(fake.now / 1000);
    const iat = typeof claims.iat === "number" ? claims.iat : Number.NaN;
    const exp = typeof claims.exp === "number" ? claims.exp : Number.NaN;
    if (!(iat <= now)) {
      return "iat in the future";
    }
    if (!(exp > now)) {
      return "expired";
    }
    if (exp - iat > MAX_SECRET_SECONDS) {
      return "lives longer than 6 months";
    }
    const ok = await crypto.subtle.verify(
      ES256,
      key.publicKey,
      fromB64url(s),
      new TextEncoder().encode(`${h}.${p}`),
    );
    if (!ok) {
      return "bad signature";
    }
    if (!fake.clients.has(clientId)) {
      return "unknown client";
    }
    return null;
  }

  async function issueTokens(
    clientId: string,
    sub: string,
    email: string,
    isPrivateEmail: boolean,
    nonce: string | null,
  ) {
    const refresh = `r${randomBytes(16).toString("hex")}.0.${randomBytes(8).toString("base64url")}`;
    const access = `a${randomBytes(16).toString("hex")}.0.${randomBytes(8).toString("base64url")}`;
    fake.tokens.set(refresh, {
      clientId,
      sub,
      kind: "refresh_token",
      parent: null,
      revoked: false,
    });
    fake.tokens.set(access, {
      clientId,
      sub,
      kind: "access_token",
      parent: refresh,
      revoked: false,
    });
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refresh,
      id_token: await fake.idToken({ aud: clientId, sub, email, isPrivateEmail, nonce }),
    };
  }

  function tokenRevoked(token: IssuedToken): boolean {
    if (token.revoked) {
      return true;
    }
    const parent = token.parent ? fake.tokens.get(token.parent) : null;
    return Boolean(parent?.revoked);
  }

  async function handle(input: string, init?: RequestInit): Promise<Response> {
    const url = new URL(input);
    if (url.origin !== FAKE_APPLE_ORIGIN) {
      throw new Error(`fake Apple: refusing to fetch ${url.origin} (tests never hit the network)`);
    }
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string"
        ? init.body
        : // Better Auth hands fetch a URLSearchParams body.
          init?.body && typeof init.body === "object" && "append" in init.body
          ? String(init.body)
          : "";
    const params = new URLSearchParams(method === "GET" ? url.search : body);
    fake.calls.push({ method, path: url.pathname, form: Object.fromEntries(params) });

    if (url.pathname === "/auth/keys" && method === "GET") {
      return Response.json(fake.jwks());
    }

    if (url.pathname === "/auth/authorize" && method === "GET") {
      const client = fake.clients.get(params.get("client_id") ?? "");
      if (!client || client.kind !== "services") {
        return authorizePage({ code: "invalid_client", message: "Invalid client." });
      }
      if (!client.returnUrls.includes(params.get("redirect_uri") ?? "")) {
        return authorizePage({ code: "invalid_request", message: "Invalid web redirect url." });
      }
      return authorizePage(null);
    }

    if (url.pathname === "/auth/token" && method === "POST") {
      const clientId = params.get("client_id") ?? "";
      const secret = params.get("client_secret");
      const grant = params.get("grant_type");
      if (grant === "authorization_code") {
        const code = params.get("code");
        if (!code || !secret) {
          return error(400, code ? "invalid_client" : "invalid_request");
        }
        // Seen on the real Apple: a code that isn't Apple-shaped is looked up first.
        if (!APPLE_SHAPED_CODE.test(code)) {
          return error(400, "invalid_grant", "The code has expired or has been revoked.");
        }
        if (await clientSecretProblem(clientId, secret)) {
          return error(400, "invalid_client");
        }
        const issued = fake.codes.get(code);
        if (!issued || issued.used || issued.clientId !== clientId) {
          return error(400, "invalid_grant", "The code has expired or has been revoked.");
        }
        if (issued.redirectUri !== (params.get("redirect_uri") ?? "")) {
          return error(400, "invalid_grant", "Invalid redirect_uri.");
        }
        issued.used = true;
        return Response.json(
          await issueTokens(
            clientId,
            issued.sub,
            issued.email,
            issued.isPrivateEmail,
            issued.nonce,
          ),
        );
      }
      if (grant === "refresh_token") {
        const token = fake.tokens.get(params.get("refresh_token") ?? "");
        if (!token || token.kind !== "refresh_token" || tokenRevoked(token)) {
          return error(400, "invalid_grant", "The token has expired or has been revoked.");
        }
        if (
          !secret ||
          (await clientSecretProblem(clientId, secret)) ||
          token.clientId !== clientId
        ) {
          return error(400, "invalid_client");
        }
        const access = `a${randomBytes(16).toString("hex")}.0.${randomBytes(8).toString("base64url")}`;
        fake.tokens.set(access, {
          clientId,
          sub: token.sub,
          kind: "access_token",
          parent: params.get("refresh_token"),
          revoked: false,
        });
        return Response.json({
          access_token: access,
          token_type: "Bearer",
          expires_in: 3600,
          id_token: await fake.idToken({ aud: clientId, sub: token.sub }),
        });
      }
      return error(400, "unsupported_grant_type");
    }

    if (url.pathname === "/auth/revoke" && method === "POST") {
      const token = fake.tokens.get(params.get("token") ?? "");
      // Seen on the real Apple: an unknown token answers 200 whatever the secret.
      if (!token) {
        return new Response(null, { status: 200 });
      }
      const clientId = params.get("client_id") ?? "";
      const secret = params.get("client_secret") ?? "";
      if ((await clientSecretProblem(clientId, secret)) || token.clientId !== clientId) {
        return error(400, "invalid_client");
      }
      token.revoked = true;
      return new Response(null, { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  }

  return fake;
}
