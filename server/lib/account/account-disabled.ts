// The refusal a disabled Remy ID gets at sign-in (src/lib/identity-lifecycle.ts): its words and the
// check src/auth.ts runs on a sign-in's result. No database code, so src/auth.ts can import it
// statically (Void's auth guide: helpers that reach @auth-schema load inside hooks).

/** Error code a refused sign-in carries (Google/Apple: /sign-in?error=account_disabled). */
export const ACCOUNT_DISABLED_CODE = "account_disabled";
export const ACCOUNT_DISABLED_MESSAGE =
  "This account has been disabled and can't be used to sign in. If you think this is an error, contact an administrator.";

/**
 * Whether a sign-in's result is refuseDisabledSession's refusal: an APIError whose body carries
 * ACCOUNT_DISABLED_CODE, or (Google, Apple) a redirect to /sign-in?error=account_disabled. It is
 * already audited as auth.sign_in_blocked, so src/auth.ts doesn't log a second failure.
 */
export function isAccountDisabledRefusal(returned: unknown, redirectLocation = ""): boolean {
  if (redirectLocation.includes(`error=${ACCOUNT_DISABLED_CODE}`)) {
    return true;
  }
  const body: unknown =
    typeof returned === "object" && returned !== null && "body" in returned ? returned.body : null;
  return (
    typeof body === "object" &&
    body !== null &&
    "code" in body &&
    body.code === ACCOUNT_DISABLED_CODE
  );
}
