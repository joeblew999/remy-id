/**
 * Shared TypeScript types and errors for Remy ID clients (`capacitor-remy-id` and `remy-id-verify`).
 */

/** The signed-in person. Link your own records by `sub` (the same in every Remy app), not email. */
export interface User {
  sub: string;
  email: string | null;
  emailVerified: boolean | null;
  name: string | null;
  picture: string | null;
  locale: string | null;
  /**
   * This sign-in created the Remy ID (a native sign-in that Remy ID had not seen before). Only on
   * the user `signIn` returns; offer "Used Remy before with another sign-in? Connect it"
   * (Remy ID's /account#methods). Absent or false otherwise.
   */
  isNew?: boolean;
}

/**
 * How the sign-in page is shown and how its redirect comes back:
 * - `auto` (default): system browser or phone sign-in sheet.
 * - `deepLink`: the system browser, then the OS hands the redirect to the app.
 * - `loopback`: the system browser, then a one-shot listener on 127.0.0.1.
 * - `sheet`: the phone's sign-in sheet (iOS ASWebAuthenticationSession, Android Auth Tab).
 */
export type Via = "auto" | "deepLink" | "loopback" | "sheet";

export interface SignInOptions {
  via?: Via;
  /** OIDC `prompt`; `"login"` asks for a fresh sign-in even when the browser has a session. */
  prompt?: string;
  /** Prefills the email address on Remy ID's sign-in page. */
  loginHint?: string;
  /**
   * The person pressed this provider's button. Native Apple/Google sheet when configured,
   * otherwise Remy ID's page sent straight to that provider.
   */
  provider?: Provider;
}

export interface AccessTokenOptions {
  /** Refresh even if the current token is still valid (e.g. after an API answered 401). */
  forceRefresh?: boolean;
}

export interface SignOutResult {
  /** Remy ID confirmed the refresh token is revoked. The local session ends either way. */
  revoked: boolean;
}

/**
 * A sign-in method besides the email code. Offer both buttons on every platform (App Review wants
 * Sign in with Apple wherever Google is offered); draw the Apple button no smaller than Google's.
 */
export type Provider = "apple" | "google";

/** The stable error codes shared across Remy ID clients (`remy_id_client::Error::code`). */
export const REMY_ID_ERROR_CODES = [
  "config",
  "network",
  "discovery",
  "state_mismatch",
  "issuer_mismatch",
  "authorization",
  "token",
  "id_token",
  "access_token",
  "userinfo",
  "signed_out",
  "storage",
  "cancelled",
  "unsupported",
  "browser",
] as const;

/** A client error code, or `unknown` for anything else. */
export type RemyIdErrorCode = (typeof REMY_ID_ERROR_CODES)[number] | "unknown";

/** Every client call rejects with this. Branch on `code`. */
export class RemyIdError extends Error {
  readonly code: RemyIdErrorCode;

  constructor(code: RemyIdErrorCode, message: string) {
    super(message);
    this.name = "RemyIdError";
    this.code = code;
  }

  /** Coerce an unknown error into a `RemyIdError`. */
  static from(error: unknown): RemyIdError {
    if (error instanceof RemyIdError) {
      return error;
    }
    if (typeof error === "object" && error !== null && "code" in error) {
      const { code, message } = error as { code: unknown; message?: unknown };
      const known = REMY_ID_ERROR_CODES.find((c) => c === code);
      return new RemyIdError(known ?? "unknown", typeof message === "string" ? message : "");
    }
    if (error instanceof Error) {
      return new RemyIdError("unknown", error.message);
    }
    return new RemyIdError("unknown", String(error));
  }
}

/** True when the error means nobody is signed in (show the signed-out state, offer sign-in). */
export function isSignedOut(error: unknown): boolean {
  return error instanceof RemyIdError && error.code === "signed_out";
}

/** The Remy ID client interface. */
export interface RemyId {
  /** Signs the person in and resolves with who they are. */
  signIn(options?: SignInOptions): Promise<User>;
  /** Ends a sign-in still waiting for its redirect (it rejects with `cancelled`). */
  cancelSignIn(): Promise<boolean>;
  /** The signed-in person or `null`; after a restart, restores the session from secure storage. */
  currentUser(): Promise<User | null>;
  /** A valid access token for your API (refreshed when needed). Rejects `signed_out`. */
  accessToken(options?: AccessTokenOptions): Promise<string>;
  /** Revokes the session at Remy ID and forgets it on this device. */
  signOut(): Promise<SignOutResult>;
}
