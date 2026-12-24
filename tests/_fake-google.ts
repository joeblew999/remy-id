// A fake Google for the token-exchange grant (src/lib/token-exchange.ts): it serves its key set at
// https://www.googleapis.com/oauth2/v3/certs and signs ID tokens shaped like Android Credential
// Manager's (aud = Remy ID's web client, azp = the app's Android client) or GoogleSignIn on iOS
// (aud = azp = the iOS client). Its own RS256 key; tests never hit the network.
// The web flow too (connecting Google from /account, plans/mobile-sign-in.md): `issueCode` stands in
// for the person signing in at accounts.google.com, and https://oauth2.googleapis.com/token
// redeems the code for an ID token, as Better Auth's Google provider expects.
import { randomBytes } from "node:crypto";
import type { ProviderFetch } from "../src/lib/provider-id-token";

export const FAKE_GOOGLE_ISSUER = "https://accounts.google.com";
export const FAKE_GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
export const FAKE_GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

const b64url = (bytes: ArrayBuffer | Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? bytes : new Uint8Array(bytes)).toString("base64url");

interface IssuedGoogleCode {
  clientId: string;
  redirectUri: string;
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  used: boolean;
}

export interface FakeGoogle {
  /** The fake's clock (ms); tests move it. */
  now: number;
  fetch: ProviderFetch;
  /** A stand-in for globalThis.fetch (Better Auth's own Google calls): Google goes to the fake. */
  asGlobalFetch(): (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** A web authorization code, as if the person had just signed in at Google for `clientId`. */
  issueCode(input: {
    clientId: string;
    redirectUri: string;
    sub?: string;
    email?: string;
    emailVerified?: boolean;
    name?: string;
  }): string;
  /** An ID token as Google would give the app. */
  idToken(input: {
    aud: string;
    azp: string;
    sub?: string;
    email?: string;
    emailVerified?: boolean;
    name?: string;
    nonce?: string | null;
    iat?: number;
    iss?: string;
    /** Sign with a key Google doesn't publish. */
    forge?: boolean;
  }): Promise<string>;
}

async function rsaKey() {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  return {
    kid: randomBytes(8).toString("hex"),
    privateKey: pair.privateKey,
    jwk: await crypto.subtle.exportKey("jwk", pair.publicKey),
  };
}

function bodyText(body: RequestInit["body"]): string {
  if (typeof body === "string") {
    return body;
  }
  // Better Auth hands fetch a URLSearchParams body.
  return body && typeof body === "object" && "append" in body ? String(body) : "";
}

export async function createFakeGoogle(opts: { now?: number } = {}): Promise<FakeGoogle> {
  const key = await rsaKey();
  const forged = await rsaKey();
  forged.kid = key.kid;

  const codes = new Map<string, IssuedGoogleCode>();

  async function redeem(body: string): Promise<Response> {
    const params = new URLSearchParams(body);
    const issued = codes.get(params.get("code") ?? "");
    if (params.get("grant_type") !== "authorization_code") {
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    if (
      !issued ||
      issued.used ||
      issued.clientId !== params.get("client_id") ||
      issued.redirectUri !== params.get("redirect_uri")
    ) {
      return Response.json(
        { error: "invalid_grant", error_description: "Bad Request" },
        { status: 400 },
      );
    }
    issued.used = true;
    return Response.json({
      access_token: `ya29.${randomBytes(24).toString("base64url")}`,
      expires_in: 3599,
      token_type: "Bearer",
      scope:
        "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile",
      id_token: await fake.idToken({
        aud: issued.clientId,
        azp: issued.clientId,
        sub: issued.sub,
        email: issued.email,
        emailVerified: issued.emailVerified,
        ...(issued.name ? { name: issued.name } : null),
      }),
    });
  }

  const fake: FakeGoogle = {
    now: opts.now ?? Date.now(),
    async fetch(input, init) {
      if (input === FAKE_GOOGLE_TOKEN_URL && (init?.method ?? "GET").toUpperCase() === "POST") {
        return redeem(bodyText(init?.body));
      }
      if (input !== FAKE_GOOGLE_CERTS_URL) {
        throw new Error(`fake Google: refusing to fetch ${input} (tests never hit the network)`);
      }
      return Response.json({
        keys: [{ kty: "RSA", kid: key.kid, use: "sig", alg: "RS256", n: key.jwk.n, e: key.jwk.e }],
      });
    },
    asGlobalFetch() {
      return async (input, init) => {
        if (typeof input === "string" || !("method" in input)) {
          return fake.fetch(String(input), init);
        }
        const body = input.method === "GET" ? undefined : await input.text();
        return fake.fetch(input.url, {
          method: input.method,
          headers: input.headers,
          body,
          ...init,
        });
      };
    },
    issueCode({ clientId, redirectUri, sub, email, emailVerified = true, name }) {
      const code = `4/0A${randomBytes(30).toString("base64url")}`;
      codes.set(code, {
        clientId,
        redirectUri,
        sub: sub ?? String(100_000_000_000_000_000_000n + BigInt(randomBytes(4).readUInt32BE())),
        email: email ?? "person@gmail.test",
        emailVerified,
        name: name ?? null,
        used: false,
      });
      return code;
    },
    async idToken({ aud, azp, sub, email, emailVerified = true, name, nonce, iat, iss, forge }) {
      const issuedAt = iat ?? Math.floor(fake.now / 1000);
      const claims = {
        iss: iss ?? FAKE_GOOGLE_ISSUER,
        azp,
        aud,
        sub: sub ?? String(100_000_000_000_000_000_000n + BigInt(randomBytes(4).readUInt32BE())),
        email: email ?? "person@gmail.test",
        email_verified: emailVerified,
        ...(name ? { name } : null),
        ...(nonce ? { nonce } : null),
        iat: issuedAt,
        exp: issuedAt + 3600,
      };
      const signer = forge ? forged : key;
      const input = `${b64url(JSON.stringify({ alg: "RS256", kid: signer.kid, typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
      const sig = await crypto.subtle.sign(
        RS256,
        signer.privateKey,
        new TextEncoder().encode(input),
      );
      return `${input}.${b64url(sig)}`;
    },
  };
  return fake;
}
