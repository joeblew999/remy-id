// Why an account change was refused, as a reason /account words in the person's language
// (account.email.change.*, account.passkeys.*). The server's English message stays for English
// pages and the audit log; the reason travels as the oRPC error's `data.reason`
// (src/app/routers/account.ts). Pure data, safe for the browser, the contract and tests.

export const ACCOUNT_REFUSALS = [
  /** The device signed in more than FRESH_SIGN_IN_HOURS ago. */
  "stale_sign_in",
  /** The new address is the one the account already uses. */
  "current",
  /** A staff address (either side): staff are known by their address. */
  "staff",
  /** Too many codes asked for, or checked, for that address or from this network. */
  "rate_limited",
  /** Email sign-in codes are turned off on this Remy ID. */
  "codes_off",
  /** Cloudflare won't deliver to that address (a hard bounce or a complaint). */
  "undeliverable",
  /** The code email couldn't be sent. */
  "send_failed",
  /** A wrong or expired code. */
  "invalid_code",
  /** The code was tried too many times. */
  "too_many_attempts",
  /** Another Remy ID took the address after its code was sent. */
  "taken",
  /** It is the person's last way in. */
  "last_way_in",
  /** No such passkey on this account. */
  "not_found",
] as const;
export type AccountRefusalReason = (typeof ACCOUNT_REFUSALS)[number];

/** The HTTP-like status each refusal answers with (the oRPC code follows from it). */
export type AccountRefusalStatus = 400 | 403 | 404 | 429;

/** A refused account change: the person's reason and the server's own words. */
export class AccountRefusal extends Error {
  readonly reason: AccountRefusalReason;
  readonly status: AccountRefusalStatus;

  constructor(reason: AccountRefusalReason, status: AccountRefusalStatus, message: string) {
    super(message);
    this.name = "AccountRefusal";
    this.reason = reason;
    this.status = status;
  }
}

/** An AccountRefusal, told apart by shape (a module loaded twice still counts). */
export function isAccountRefusal(error: unknown): error is AccountRefusal {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "AccountRefusal" &&
    "reason" in error &&
    "status" in error
  );
}

/** The reason an oRPC error from an account procedure carries, if any (for the page's words). */
export function refusalReason(error: unknown): AccountRefusalReason | null {
  const data =
    typeof error === "object" && error !== null && "data" in error ? error.data : undefined;
  const reason =
    typeof data === "object" && data !== null && "reason" in data ? data.reason : undefined;
  return ACCOUNT_REFUSALS.find((known) => known === reason) ?? null;
}
