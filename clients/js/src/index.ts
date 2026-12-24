/**
 * Typed bindings for `tauri-plugin-remy-id`: sign in through Remy ID from a Tauri app's page.
 *
 * The package imports nothing. Hand it Tauri's `invoke` once, in the one file of your app that
 * may import Tauri:
 *
 * ```ts
 * import { invoke } from "@tauri-apps/api/core";
 * import { createRemyId } from "tauri-plugin-remy-id-api";
 *
 * export const remyId = createRemyId(invoke);
 * ```
 *
 * The refresh token never reaches the page: it stays in Rust and the OS keychain (Android: storage
 * sealed by an Android Keystore key). The page gets the person ({@link User}) and short-lived
 * access tokens.
 */

/** The arguments the plugin's commands take. */
export type InvokeArgs = { options: SignInOptions } | { options: AccessTokenOptions };

/** Tauri's `invoke` from `@tauri-apps/api/core` (or any function with its shape, e.g. a test fake). */
export type Invoke = <T>(cmd: string, args?: InvokeArgs) => Promise<T>;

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
 * - `auto` (default): desktop `deepLink` when the OS can deliver it (a bundled macOS app, a
 *   registered scheme on Windows/Linux), else `loopback`; mobile `sheet`.
 * - `deepLink`: the system browser, then the OS hands the redirect to the app.
 * - `loopback`: the system browser, then a one-shot listener on 127.0.0.1 (works in `tauri dev`).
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
   * The person pressed this provider's button. iPhone/iPad with `nativeApple`: Apple's own Sign in
   * with Apple sheet. Everywhere else: Remy ID's page, sent straight to that provider.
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

/** The codes `tauri-plugin-remy-id` sends (`remy_id_client::Error::code`). */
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

/** A plugin error code, or `unknown` for anything else (e.g. Tauri refusing a command). */
export type RemyIdErrorCode = (typeof REMY_ID_ERROR_CODES)[number] | "unknown";

/** Every function here rejects with this. Branch on `code`. */
export class RemyIdError extends Error {
  readonly code: RemyIdErrorCode;

  constructor(code: RemyIdErrorCode, message: string) {
    super(message);
    this.name = "RemyIdError";
    this.code = code;
  }

  /** Whatever `invoke` rejected with, as a `RemyIdError`. */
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

/** The plugin's commands, typed. */
export interface RemyId {
  /**
   * Signs the person in and resolves with who they are: Remy ID's page in the system browser
   * (desktop) or the sign-in sheet (phones), or Apple's own sheet for `{ provider: "apple" }` on
   * iPhone with `nativeApple`.
   */
  signIn(options?: SignInOptions): Promise<User>;
  /** Ends a sign-in still waiting for its redirect (it rejects with `cancelled`). */
  cancelSignIn(): Promise<boolean>;
  /** The signed-in person or `null`; after a restart, restores the session from the keychain. */
  currentUser(): Promise<User | null>;
  /** A valid access token for your API (refreshed when needed). Rejects `signed_out`. */
  accessToken(options?: AccessTokenOptions): Promise<string>;
  /** Revokes the session at Remy ID and forgets it on this device. */
  signOut(): Promise<SignOutResult>;
}

const PLUGIN = "plugin:remy-id|";

/** The plugin's commands over `invoke`. */
export function createRemyId(invoke: Invoke): RemyId {
  async function call<T>(command: string, args?: InvokeArgs): Promise<T> {
    try {
      return await invoke<T>(PLUGIN + command, args);
    } catch (error) {
      throw RemyIdError.from(error);
    }
  }
  return {
    signIn: (options = {}) => call<User>("sign_in", { options }),
    cancelSignIn: () => call<boolean>("cancel_sign_in"),
    currentUser: () => call<User | null>("current_user"),
    accessToken: (options = {}) => call<string>("access_token", { options }),
    signOut: () => call<SignOutResult>("sign_out"),
  };
}
