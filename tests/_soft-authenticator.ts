// A software WebAuthn authenticator for tests: what a phone or a password manager does when a page
// asks it to make a passkey (navigator.credentials.create) or to sign in with one
// (navigator.credentials.get), built here from node:crypto: an ES256 (P-256) key, "none"
// attestation, a minimal CBOR encoder for the attestation object and the COSE key, and flags for a
// person present and verified (a PIN, a fingerprint). No browser, no outside package.
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { base64url } from "jose";

/** A CBOR map, its pairs in order (COSE keys are integers, so no plain object). */
interface CborMap {
  readonly pairs: ReadonlyArray<readonly [Cbor, Cbor]>;
}
type Cbor = number | string | Uint8Array | ReadonlyArray<Cbor> | CborMap;

function map(...pairs: ReadonlyArray<readonly [Cbor, Cbor]>): CborMap {
  return { pairs };
}

/** A CBOR head: the major type and a length up to 65,535 (all WebAuthn needs). */
function head(major: number, length: number): Array<number> {
  if (length < 24) {
    return [(major << 5) | length];
  }
  if (length < 256) {
    return [(major << 5) | 24, length];
  }
  return [(major << 5) | 25, length >> 8, length & 0xff];
}

/** CBOR (RFC 8949) for the few types WebAuthn uses: integers, byte and text strings, arrays, maps. */
export function cbor(value: Cbor): Uint8Array {
  const out: Array<number> = [];
  const put = (item: Cbor): void => {
    if (typeof item === "number") {
      out.push(...(item >= 0 ? head(0, item) : head(1, -1 - item)));
    } else if (typeof item === "string") {
      const bytes = new TextEncoder().encode(item);
      out.push(...head(3, bytes.length), ...bytes);
    } else if (ArrayBuffer.isView(item)) {
      out.push(...head(2, item.length), ...item);
    } else if ("pairs" in item) {
      out.push(...head(5, item.pairs.length));
      for (const [key, entry] of item.pairs) {
        put(key);
        put(entry);
      }
    } else {
      out.push(...head(4, item.length));
      item.forEach(put);
    }
  };
  put(value);
  return Uint8Array.from(out);
}

function b64url(bytes: Uint8Array): string {
  return base64url.encode(bytes);
}

function sha256(data: Uint8Array | string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function concat(...parts: Array<Uint8Array>): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** User present (UP), user verified (UV), attested credential data (AT). */
const FLAG = { up: 0x01, uv: 0x04, at: 0x40 } as const;

/** What a server's creation options say (PublicKeyCredentialCreationOptionsJSON, as far as used). */
export interface CreationOptions {
  challenge: string;
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
}

/** What a server's request options say (PublicKeyCredentialRequestOptionsJSON, as far as used). */
export interface RequestOptions {
  challenge: string;
  rpId?: string;
}

export interface SoftCredential {
  id: string;
  rpId: string;
  userHandle: string;
  privateKey: KeyObject;
  counter: number;
}

/** A device holding passkeys. `origin` is the page the ceremony runs on. */
export class SoftAuthenticator {
  readonly credentials: Array<SoftCredential> = [];
  /** Apple Passwords' AAGUID, so the server can name the authenticator. */
  aaguid = Uint8Array.from("fbfc3007154e4ecc8c0b6e020557d7bd".match(/../g) ?? [], (pair) =>
    Number.parseInt(pair, 16),
  );

  constructor(readonly origin: string) {}

  private clientData(type: "webauthn.create" | "webauthn.get", challenge: string): Uint8Array {
    return new TextEncoder().encode(
      JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }),
    );
  }

  /** navigator.credentials.create: a new ES256 passkey, "none" attestation, as JSON for the server. */
  create(options: CreationOptions, rpId = options.rp.id ?? new URL(this.origin).hostname) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const coseKey = cbor(
      map(
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, base64url.decode(jwk.x ?? "")],
        [-3, base64url.decode(jwk.y ?? "")],
      ),
    );
    const credentialId = new Uint8Array(randomBytes(16));
    const idLength = Uint8Array.from([credentialId.length >> 8, credentialId.length & 0xff]);
    const authData = concat(
      sha256(rpId),
      Uint8Array.from([FLAG.up | FLAG.uv | FLAG.at]),
      Uint8Array.from([0, 0, 0, 0]),
      this.aaguid,
      idLength,
      credentialId,
      coseKey,
    );
    const attestationObject = cbor(
      map(["fmt", "none"], ["attStmt", map()], ["authData", authData]),
    );
    const id = b64url(credentialId);
    this.credentials.push({ id, rpId, userHandle: options.user.id, privateKey, counter: 0 });
    return {
      id,
      rawId: id,
      type: "public-key",
      response: {
        clientDataJSON: b64url(this.clientData("webauthn.create", options.challenge)),
        attestationObject: b64url(attestationObject),
        transports: ["internal", "hybrid"],
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }

  /** navigator.credentials.get: signs the challenge with a passkey made for this RP ID. */
  get(options: RequestOptions, credential = this.credentials.at(-1), tamper = false) {
    if (!credential) {
      throw new Error("soft authenticator: no passkey");
    }
    credential.counter += 1;
    const c = credential.counter;
    const authData = concat(
      sha256(options.rpId ?? credential.rpId),
      Uint8Array.from([FLAG.up | FLAG.uv]),
      Uint8Array.from([(c >>> 24) & 0xff, (c >> 16) & 0xff, (c >> 8) & 0xff, c & 0xff]),
    );
    const clientDataJSON = this.clientData("webauthn.get", options.challenge);
    const signer = createSign("SHA256");
    signer.update(concat(authData, sha256(clientDataJSON)));
    const signature = new Uint8Array(signer.sign(credential.privateKey));
    if (tamper) {
      signature[signature.length - 1] ^= 0xff;
    }
    return {
      id: credential.id,
      rawId: credential.id,
      type: "public-key",
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
        userHandle: credential.userHandle,
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }
}
