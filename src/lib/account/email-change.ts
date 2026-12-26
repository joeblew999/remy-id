// A new address by code (oRPC account.email.change.start / .confirm; plans/product.md stage 8):
// the person types an address, a 6-digit code goes to it, they type the code, and the account uses
// that address from then on (sign-in codes, the `email` claim). account.email.use, its sibling,
// takes an address a linked provider already verified; this one proves the address by the code.
//
// The code is Better Auth's own (the emailOTP plugin's `changeEmail`, called server side through
// src/app/account-auth.ts): stored hashed, three tries, ten minutes, sent by the same email and
// retry queue as the sign-in codes (src/lib/sign-in-code-email.ts, purpose "change-email").
//
// - Fresh sign-in: the device signed in within FRESH_SIGN_IN_HOURS, as for disconnecting a method.
//   A stolen session alone can't move the account to an attacker's address.
// - Staff addresses (either side) are refused: staff are known by their address (ADMIN_EMAILS).
// - A taken address is never revealed: Better Auth sends no code to an address another Remy ID
//   has and answers the same; the audit row (staff's words) records it under the same action, so
//   even the person's own export can't tell the two apart. Its code can't arrive, so it can't be
//   confirmed; if another Remy ID takes the address after a code went out, the confirm says so
//   (the person proved they hold the address by then).
// - Rate limits: the same Cloudflare limiters as the sign-in codes, under the same keys, so a code
//   for a new address and a sign-in code share one count per address and per network
//   (src/lib/auth-rate-limits.ts).
// - After the change: the old address's sign-in code stops working, the apps that know the person
//   get `identifier-changed` (signed first: a signing failure changes nothing), and both addresses
//   are told by email (src/lib/account-notices.ts), the old one first: that is where a takeover
//   would be noticed.
import { userTable, verificationTable } from "@auth-schema";
import { and, db, eq, ne } from "void/db";
import { AccountRefusal } from "./account-refusal";
import type { AccountRefusalReason } from "./account-refusal";
import { noticeLocale, tellPerson } from "./account-notices";
import { isStaff } from "../admin/staff";
import { AUDIT_ACTIONS } from "../admin/admin-catalog";
import { recordAudit } from "../admin/audit";
import { refusedFor } from "../auth/auth-rate-limits";
import type { AuthLimitCheck, AuthLimiterEnv } from "../auth/auth-rate-limits";
import {
  FRESH_SIGN_IN_HOURS,
  findUser,
  isFreshSignIn,
  noticeDetail,
  planNotices,
  sendNotices,
} from "./identity-lifecycle";
import type { LifecycleDeps } from "./identity-lifecycle";
import { noticeSummary } from "../auth/security-events";
import type { NoticeSummary } from "../auth/security-events";
import { takeCodeSend } from "../auth/sign-in-code-email";

/** What the procedures need from Better Auth (src/app/account-auth.ts). */
export interface EmailChanger {
  /** Sends a code to `newEmail` for the caller's session (none when another Remy ID has it). */
  requestEmailChange(newEmail: string): Promise<void>;
  /** Checks the code and moves the caller's account to `newEmail`. */
  changeEmail(newEmail: string, otp: string): Promise<void>;
}

export interface EmailChangeDeps extends LifecycleDeps {
  changer: EmailChanger;
  /** The Worker env's rate limiter bindings (none in a test env: nothing is limited). */
  limiters: AuthLimiterEnv;
}

// ---------------------------------------------------------------------------------------------
// The server's words (/account words each reason in the person's language)
// ---------------------------------------------------------------------------------------------

export const EMAIL_CHANGE_MESSAGES: Readonly<
  Record<
    Extract<
      AccountRefusalReason,
      | "stale_sign_in"
      | "current"
      | "staff"
      | "rate_limited"
      | "codes_off"
      | "undeliverable"
      | "send_failed"
      | "invalid_code"
      | "too_many_attempts"
      | "taken"
    >,
    string
  >
> = {
  stale_sign_in: `For your safety, sign in again before changing your email address: this device signed in more than ${FRESH_SIGN_IN_HOURS} hours ago.`,
  current: "Your account already uses that address.",
  staff:
    "Staff accounts are known by their address (ADMIN_EMAILS), so a staff address can't be changed here or taken over: ask an admin.",
  rate_limited: "Too many codes were asked for. Please wait a minute and try again.",
  codes_off: "Email codes are turned off on this Remy ID, so the address can't be confirmed.",
  undeliverable: "We can't deliver email to that address. Check it, or use another address.",
  send_failed: "We couldn't send the code. Please try again.",
  invalid_code:
    "This code isn't valid or has expired. Enter the code from the most recent email, or send a new one.",
  too_many_attempts: "This code has been tried too many times. Send a new code to continue.",
  taken:
    "That address now belongs to another Remy ID account. To merge the two accounts, contact an administrator.",
};

function refuse(
  reason: keyof typeof EMAIL_CHANGE_MESSAGES,
  status: 400 | 403 | 429 = 400,
): AccountRefusal {
  return new AccountRefusal(reason, status, EMAIL_CHANGE_MESSAGES[reason]);
}

// ---------------------------------------------------------------------------------------------
// Checks both steps share
// ---------------------------------------------------------------------------------------------

/** The Worker env as the rate limits read it (src/middleware/00.auth-rate-limit.ts does the same). */
function isLimiterEnv(env: unknown): env is AuthLimiterEnv {
  return typeof env === "object" && env !== null;
}

/** The Worker env's rate limiter bindings (an env without them limits nothing). */
export function limiterEnv(env: unknown): AuthLimiterEnv {
  return isLimiterEnv(env) ? env : {};
}

function normalize(address: string): string {
  return address.trim().toLowerCase();
}

/** Refuses a stale sign-in, the current address and staff addresses. */
async function checkChange(
  deps: EmailChangeDeps,
  user: { email: string },
  address: string,
  sessionCreatedAt: number,
): Promise<void> {
  if (!isFreshSignIn(sessionCreatedAt, deps.now)) {
    throw refuse("stale_sign_in", 403);
  }
  if (address === normalize(user.email)) {
    throw refuse("current");
  }
  if ((await isStaff(user.email, deps.env)) || (await isStaff(address, deps.env))) {
    throw refuse("staff");
  }
}

async function limit(deps: EmailChangeDeps, checks: ReadonlyArray<AuthLimitCheck>): Promise<void> {
  if ((await refusedFor(deps.limiters, checks)) !== null) {
    throw refuse("rate_limited", 429);
  }
}

/**
 * Another Remy ID that uses this address, for the audit row only. On the user table's unique email
 * index: Better Auth stores addresses lower-cased, and `address` is.
 */
async function otherOwner(address: string, userId: string): Promise<string | null> {
  const row = await db
    .select({ id: userTable.id })
    .from(userTable)
    .where(and(eq(userTable.email, address), ne(userTable.id, userId)))
    .limit(1)
    .get();
  return row?.id ?? null;
}

/** A Better Auth APIError's code or message, read by shape. */
function authErrorOf(error: unknown): { code: string; message: string } | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const body = "body" in error && typeof error.body === "object" ? error.body : null;
  const code =
    body && body !== null && "code" in body && typeof body.code === "string" ? body.code : "";
  const message =
    body && body !== null && "message" in body && typeof body.message === "string"
      ? body.message
      : "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  return code || message ? { code, message } : null;
}

/** What a Better Auth refusal means for the person, or null for anything else (rethrown). */
function refusalOf(error: unknown): AccountRefusal | null {
  const known = authErrorOf(error);
  if (!known) {
    return null;
  }
  switch (known.code) {
    case "INVALID_OTP":
    case "OTP_EXPIRED":
      return refuse("invalid_code");
    case "TOO_MANY_ATTEMPTS":
      return refuse("too_many_attempts", 403);
    case "EMAIL_OTP_OFF":
      return refuse("codes_off", 403);
    default:
      return known.message === "Email already in use" ||
        /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(known.message)
        ? refuse("taken")
        : null;
  }
}

// ---------------------------------------------------------------------------------------------
// The two steps
// ---------------------------------------------------------------------------------------------

export interface EmailChangeStarted {
  ok: true;
  /** Where the code went (the address as typed, lower-cased). */
  sentTo: string;
  /** The email didn't leave at once and is being retried on the sign-in-codes queue. */
  delayed: boolean;
}

/** account.email.change.start: a code to the new address (or, for a taken one, the same answer). */
export async function startEmailChange(
  deps: EmailChangeDeps,
  input: { userId: string; email: string; sessionCreatedAt: number },
): Promise<EmailChangeStarted> {
  const user = await findUser(input.userId);
  const address = normalize(input.email);
  await checkChange(deps, user, address, input.sessionCreatedAt);
  await limit(deps, [
    { role: "codeSendEmail", key: `change-email-user:${user.id}` },
    { role: "codeSendEmail", key: `change-email-target:${address}` },
    { role: "codeSendIp", key: `ip:${deps.meta.ip ?? "unknown"}` },
  ]);
  const owner = await otherOwner(address, user.id);
  try {
    await deps.changer.requestEmailChange(address);
  } catch (error) {
    throw refusalOf(error) ?? error;
  }
  const sent = takeCodeSend();
  if (sent?.kind === "failed") {
    throw refuse(sent.failure.kind === "bounced" ? "undeliverable" : "send_failed");
  }
  await recordAudit(deps.audit, {
    action: AUDIT_ACTIONS.emailChangeStarted,
    actorEmail: user.email,
    target: user.email,
    detail: owner
      ? `${user.email} asked to change to ${address}, which is another Remy ID (id ${owner}): no code sent, and the person was answered as if one was`
      : `${user.email} asked to change to ${address}: ${sent?.kind === "retrying" ? `the code email is being retried (${sent.failure.code})` : "a code was sent there"}`,
    meta: deps.meta,
  });
  return { ok: true, sentTo: address, delayed: sent?.kind === "retrying" };
}

export interface EmailChanged extends NoticeSummary {
  ok: true;
  email: string;
  previousEmail: string;
}

/** account.email.change.confirm: the code from the new address moves the account to it. */
export async function confirmEmailChange(
  deps: EmailChangeDeps,
  input: { userId: string; email: string; code: string; sessionCreatedAt: number },
): Promise<EmailChanged> {
  const user = await findUser(input.userId);
  const address = normalize(input.email);
  await checkChange(deps, user, address, input.sessionCreatedAt);
  await limit(deps, [{ role: "codeCheckEmail", key: `change-email-check:${user.id}:${address}` }]);
  // Signed first: a signing failure changes nothing.
  const prepared = await planNotices(deps, user, "identifier-changed");
  try {
    await deps.changer.changeEmail(address, input.code.trim());
  } catch (error) {
    throw refusalOf(error) ?? error;
  }
  // No code asked for the old address signs anyone in any more.
  await db
    .delete(verificationTable)
    .where(eq(verificationTable.identifier, `sign-in-otp-${normalize(user.email)}`));
  await sendNotices(deps, prepared);
  const now = deps.now ?? Date.now();
  tellPerson({ env: deps.env, now }, await noticeLocale(user.id), [
    { kind: "email-changed", to: user.email, email: address, previous: user.email },
    { kind: "email-changed", to: address, email: address, previous: user.email },
  ]);
  const summary = noticeSummary(prepared);
  await recordAudit(deps.audit, {
    action: AUDIT_ACTIONS.emailChanged,
    actorEmail: address,
    target: user.email,
    detail: `${user.email} now uses ${address} (confirmed by a code sent there; id ${user.id}); ${noticeDetail(summary)}`,
    meta: deps.meta,
  });
  return { ok: true, email: address, previousEmail: user.email, ...summary };
}
