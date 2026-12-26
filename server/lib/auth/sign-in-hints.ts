// What an app may ask of /sign-in through its authorize request (plans/remy-sport-on-remy-id.md N3):
// - `login_hint` (OIDC): the email address to fill in;
// - `idp_hint`: the sign-in method to go straight to: `google` or `apple` (Remy ID starts it at once),
//   or `email` (only the email code is shown). The other methods stay one tap away.
// Both ride in the authorize query, which @better-auth/oauth-provider signs and hands to /sign-in
// unchanged (its query schema passes unknown parameters through), so the page reads them from its
// own URL. The shared client (clients/) sends them. Nothing here grants anything: a hint only
// changes what the page shows first.

export const IDP_HINTS = ["google", "apple", "email"] as const;
export type IdpHint = (typeof IDP_HINTS)[number];

/** Longest address the page fills in (RFC 5321's limit for a path). */
const MAX_EMAIL_LENGTH = 254;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+$/;

/** `login_hint` when it looks like an email address, else null (an opaque hint is ignored). */
export function readLoginHint(search: string): string | null {
  const hint = new URLSearchParams(search).get("login_hint")?.trim() ?? "";
  return hint.length <= MAX_EMAIL_LENGTH && EMAIL_SHAPE.test(hint) ? hint : null;
}

/** `idp_hint` when it names a method Remy ID knows, else null. */
export function readIdpHint(search: string): IdpHint | null {
  const hint = new URLSearchParams(search).get("idp_hint")?.trim().toLowerCase() ?? "";
  return IDP_HINTS.find((known) => known === hint) ?? null;
}

export interface EnabledMethods {
  google: boolean;
  apple: boolean;
  email: boolean;
}

/** The method the page shows on its own (others behind "Other ways to sign in"), if any. */
export function focusedMethod(hint: IdpHint | null, enabled: EnabledMethods): IdpHint | null {
  if (!hint || !enabled[hint]) {
    return null;
  }
  // Nothing else to offer: the page looks the same either way.
  const others = IDP_HINTS.filter((method) => method !== hint && enabled[method]);
  return others.length > 0 ? hint : null;
}

/**
 * The provider to start as soon as the page knows it is on: the hinted Google or Apple, unless the
 * person was just sent back from it with an error (then they choose).
 */
export function autoStartProvider(
  hint: IdpHint | null,
  enabled: EnabledMethods,
  search: string,
): "google" | "apple" | null {
  if ((hint !== "google" && hint !== "apple") || !enabled[hint]) {
    return null;
  }
  return new URLSearchParams(search).has("error") ? null : hint;
}

/**
 * An address under the reserved `.test` domain (RFC 2606). Not staff as well, it is a test identity
 * (src/lib/test-sign-in.ts, plans/remy-sport-on-remy-id.md N2): it needs no Turnstile on /sign-in.
 */
export function isTestAddress(email: string | null | undefined): boolean {
  const address = email?.trim().toLowerCase() ?? "";
  const at = address.lastIndexOf("@");
  return at > 0 && address.slice(at + 1).endsWith(".test");
}
