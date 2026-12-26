// Plain words for the `?error=<code>` Better Auth puts on /sign-in when Google or Apple sends
// someone back without signing them in (src/auth.ts `onAPIError.errorURL`, the provider's own
// codes, and Remy ID's account_disabled). Known codes get their own sentence; any other code is
// never shown as it is (it is the provider's or Better Auth's jargon, and anyone can put text in a
// URL): the page says sign-in didn't complete and gives a reference, which the sign-in page's
// loader logs with the code (`sign_in.error_shown`), so staff can look it up.
//
// Pure: the loader (src/pages/sign-in.server.ts) picks the kind, the page words it.
import { ACCOUNT_DISABLED_CODE } from "../account/account-disabled";

export type SignInErrorKind =
  | "cancelled"
  | "disabled"
  | "restart"
  | "no_email"
  | "unverified"
  | "not_linked"
  | "failed";

/** What the sign-in page shows for a code: its kind, and a reference when the code isn't known. */
export type SignInError =
  | { kind: Exclude<SignInErrorKind, "failed"> }
  | { kind: "failed"; reference: string };

const KNOWN_CODES: Readonly<Record<string, Exclude<SignInErrorKind, "failed">>> = {
  // The person said no at Google or Apple (OAuth 2.0's access_denied; Apple's own words for it).
  access_denied: "cancelled",
  user_cancelled_authorize: "cancelled",
  user_cancelled_login: "cancelled",
  // A disabled Remy ID (src/lib/identity-lifecycle.ts refuses its sign-in).
  [ACCOUNT_DISABLED_CODE]: "disabled",
  // The sign-in's state is gone or belongs to another tab or browser: starting again fixes it.
  state_mismatch: "restart",
  state_not_found: "restart",
  please_restart_the_process: "restart",
  payload_expired: "restart",
  // The provider gave no email address, or one it hasn't verified.
  email_not_found: "no_email",
  email_not_verified: "unverified",
  // The provider's account can't be joined to the Remy ID with that address.
  account_not_linked: "not_linked",
  unable_to_link_account: "not_linked",
  email_does_not_match: "not_linked",
  account_already_linked_to_different_user: "not_linked",
};

/** The kind of a code; "failed" for any code not listed above. */
export function signInErrorKind(code: string): SignInErrorKind {
  return Object.hasOwn(KNOWN_CODES, code) ? (KNOWN_CODES[code] ?? "failed") : "failed";
}

/** A reference for a failure: Cloudflare's ray id when there is one (it is on every log line), else 16 random hex digits. */
export function failureReference(cfRay: string | null | undefined): string {
  const ray = cfRay?.trim();
  if (ray && /^[\w-]{1,64}$/.test(ray)) {
    return ray;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
