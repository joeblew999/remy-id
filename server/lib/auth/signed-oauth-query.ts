// The OAuth request /sign-in and /consent carry, as Better Auth signed it when it sent the person
// there from /oauth2/authorize: the parameters it lists in `ba_param`, plus `sig` (the same subset
// @better-auth/oauth-provider's browser client sends as `oauth_query`, its buildSignedOAuthQuery,
// which the package doesn't export). Anything added to the URL afterwards, such as the `error` a
// provider sends back with, is left out, so the signature still checks.
//
// Pure: the server checks the signature (auth.api, with the secret); this only picks the part to check.

const SIGNED_PARAMETER_NAMES = "ba_param";

/** The signed part of a sign-in or consent URL's query; null when it carries no signature. */
export function signedOAuthQuery(search: string): string | null {
  const params = new URLSearchParams(search);
  const names = new Set(params.getAll(SIGNED_PARAMETER_NAMES));
  if (!params.has("sig") || names.size === 0) {
    return null;
  }
  const signed = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === SIGNED_PARAMETER_NAMES || names.has(key)) {
      signed.append(key, value);
    }
  }
  return signed.toString();
}
