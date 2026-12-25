// What the person's own data looks like outside the Worker (account.export and account.signIns.list,
// src/lib/account-data.ts): shared by the contract, /account and the tests. No database code
// (tests/layers.test.ts): the browser loads this file.

/** How a sign-in in the person's history ended: in, a wrong or expired code, a disabled account. */
export const SIGN_IN_OUTCOMES = ["success", "failure", "refused"] as const;
export type SignInOutcome = (typeof SIGN_IN_OUTCOMES)[number];

/** The audit actions that are sign-ins, and the outcome each means (src/auth.ts, token exchange). */
export const SIGN_IN_ACTION_OUTCOMES: Readonly<Record<string, SignInOutcome>> = {
  "auth.sign_in": "success",
  "auth.sign_in_failed": "failure",
  "auth.sign_in_blocked": "refused",
};

/** How a sign-in was made, as the audit row's target names it ("email-otp", "google", "apple", "passkey"). */
export const SIGN_IN_METHODS = ["email-otp", "google", "apple", "passkey"] as const;
export type SignInMethodName = (typeof SIGN_IN_METHODS)[number];

export function signInMethodOf(target: string | null | undefined): SignInMethodName | null {
  return SIGN_IN_METHODS.find((method) => method === target) ?? null;
}

/** The export file's format; a later shape gets a new number. */
export const EXPORT_FORMAT = "remy-id.account-export/1";

/**
 * The most of each growing list one export carries, newest first: a person's unexpired sessions
 * and their audit rows can be many. A list cut short says so (`truncated`).
 */
export const EXPORT_LIMITS = { sessions: 200, activity: 1000 } as const;

/** Sign-ins /account shows before "Show more", and how many each "Show more" adds. */
export const HISTORY_FIRST_PAGE = 10;
export const HISTORY_MORE_PAGE = 25;
