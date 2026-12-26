// The words and limits of passkeys (account.passkeys.*, /account, /sign-in; plans/product.md
// stage 8). Pure data, safe for the browser, the contract and tests; the logic is in
// src/lib/passkeys.ts and src/auth.ts (Better Auth's passkey plugin).

/** A person may register at most this many passkeys (Better Auth's options endpoint refuses more). */
export const PASSKEY_LIMIT = 20;

/** The most passkeys one list reads: the limit, plus room for a staff merge of two people. */
export const PASSKEYS_READ_MAX = 100;

/** The longest name a passkey may have (the add ceremony and account.passkeys.rename). */
export const PASSKEY_NAME_MAX = 100;

/** The audit target and sign-in history method of a passkey sign-in. */
export const PASSKEY_METHOD = "passkey";

/** Why a passkey can't be removed. */
export const PASSKEY_BLOCKERS = ["last_way_in"] as const;
export type PasskeyBlocker = (typeof PASSKEY_BLOCKERS)[number];

/** The codes src/auth.ts answers the add ceremony with (the page words each). */
export const PASSKEY_ERROR = {
  limit: "PASSKEY_LIMIT",
  nameTooLong: "PASSKEY_NAME_TOO_LONG",
} as const;

/** Better Auth's passkey endpoints under /api/auth (the ceremonies; the rest go through oRPC). */
export const PASSKEY_PATHS = {
  registerOptions: "/passkey/generate-register-options",
  register: "/passkey/verify-registration",
  signInOptions: "/passkey/generate-authenticate-options",
  signIn: "/passkey/verify-authentication",
} as const;
