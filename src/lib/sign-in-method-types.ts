// The words of the sign-in methods procedures (account.methods.*, account.email.use;
// plans/mobile-sign-in.md, "One person, several sign-in methods"). Pure data, safe for the
// browser, the contract and tests; the logic is in src/lib/account-methods.ts.

/** The longest display name a person may set (account.profile.update; /account's field). */
export const DISPLAY_NAME_MAX = 100;

/** A provider's name as people read it ("Google", "Apple"). */
export const PROVIDER_NAME: Readonly<Record<string, string>> = { google: "Google", apple: "Apple" };

/** Providers a person can connect from /account. */
export const CONNECTABLE_PROVIDERS = ["google", "apple"] as const;
export type ConnectableProvider = (typeof CONNECTABLE_PROVIDERS)[number];

export function isConnectableProvider(value: string): value is ConnectableProvider {
  return (CONNECTABLE_PROVIDERS as ReadonlyArray<string>).includes(value);
}

/** Why email codes are no way in right now. */
export const EMAIL_CODE_REASONS = ["off", "relay_forwarding_off", "relay_unlinked"] as const;
export type EmailCodeReason = (typeof EMAIL_CODE_REASONS)[number];

/** Why a method can't be disconnected. */
export const DISCONNECT_BLOCKERS = ["last_way_in", "relay_needs_apple"] as const;
export type DisconnectBlocker = (typeof DISCONNECT_BLOCKERS)[number];

/** Why a method's address can't become the one Remy ID uses. */
export const ADDRESS_BLOCKERS = ["none", "unverified", "current", "staff", "taken"] as const;
export type AddressBlocker = (typeof ADDRESS_BLOCKERS)[number];

/** The error code /account?link=<provider>&error=… names when that account is another Remy ID. */
export const LINK_CONFLICT_CODE = "link_conflict";

/** Where the provider round trip comes back to (/account's "Sign-in methods" section). */
export const METHODS_ANCHOR = "methods";

export function connectCallbacks(provider: ConnectableProvider): {
  callbackURL: string;
  errorCallbackURL: string;
} {
  return {
    callbackURL: `/account?connected=${provider}#${METHODS_ANCHOR}`,
    errorCallbackURL: `/account?link=${provider}#${METHODS_ANCHOR}`,
  };
}

/** "b…@example.com": enough for the person to recognise their other Remy ID, no more. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) {
    return "…";
  }
  return `${email.slice(0, 1)}…${email.slice(at)}`;
}

/** Whether a string looks like maskEmail's output (/account shows only that from the URL). */
export function isMaskedEmail(value: string): boolean {
  return /^[^\s@<>"'&]…@[A-Za-z0-9.-]{1,253}$/u.test(value);
}
