// Bytes for tests without Node's Buffer (Void's Worker types make it `any`; tests/tsconfig.json).
import { base64url } from "jose";

/** base64url of `value`: UTF-8 text, or raw bytes. */
export function toBase64Url(value: string | ArrayBuffer | Uint8Array): string {
  return base64url.encode(typeof value === "string" ? value : new Uint8Array(value));
}

/** The bytes a base64url string holds (on a plain ArrayBuffer, as Web Crypto wants). */
export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(base64url.decode(value));
}

/** The UTF-8 text a base64url string holds. */
export function textOfBase64Url(value: string): string {
  return new TextDecoder().decode(base64url.decode(value));
}

/** Standard base64 (with padding) of raw bytes, as PEM bodies use. */
export function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}
