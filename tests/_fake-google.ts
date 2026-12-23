// A fake Google for the token-exchange grant (src/lib/token-exchange.ts): it serves its key set at
// https://www.googleapis.com/oauth2/v3/certs and signs ID tokens shaped like Android Credential
// Manager's (aud = Remy ID's web client, azp = the app's Android client) or GoogleSignIn on iOS
// (aud = azp = the iOS client). Its own RS256 key; tests never hit the network.
import { randomBytes } from "node:crypto";
import type { ProviderFetch } from "../src/lib/provider-id-token";

export const FAKE_GOOGLE_ISSUER = "https://accounts.google.com";
export const FAKE_GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

const b64url = (bytes: ArrayBuffer | Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? bytes : new Uint8Array(bytes)).toString("base64url");

export interface FakeGoogle {
  /** The fake's clock (ms); tests move it. */
  now: number;
  fetch: ProviderFetch;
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

export async function createFakeGoogle(opts: { now?: number } = {}): Promise<FakeGoogle> {
  const key = await rsaKey();
  const forged = await rsaKey();
  forged.kid = key.kid;

  const fake: FakeGoogle = {
    now: opts.now ?? Date.now(),
    async fetch(input) {
      if (input !== FAKE_GOOGLE_CERTS_URL) {
        throw new Error(`fake Google: refusing to fetch ${input} (tests never hit the network)`);
      }
      return Response.json({
        keys: [{ kty: "RSA", kid: key.kid, use: "sig", alg: "RS256", n: key.jwk.n, e: key.jwk.e }],
      });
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
