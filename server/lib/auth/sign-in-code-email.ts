// The sign-in code email (src/auth.ts, emailOTP's sendVerificationOTP), sent so that the person and
// the audit log are told what really happened (gap 3 of the 1M-user review).
//
// The send is awaited in the request: Cloudflare answers in well under a second, and only then is it
// known whether the code left. The outcome decides what the sign-in page says:
//   - accepted: the code screen, as before; audited as sent.
//   - a passing failure (Cloudflare's rate limit, a 5xx, a timeout whose outcome is unknown): the
//     code goes on the `sign-in-codes` Void queue (src/queues/sign-in-codes.ts) and is retried a few
//     times within its 10 minutes (CODE_RETRY_DELAYS_S); the page moves on and says sending is slow.
//     A retry can deliver a duplicate of the same code, which is harmless. Audited as failed, with
//     "retrying"; the queue audits the final outcome (sent on attempt N, or gave up).
//   - a lasting failure: the page says so. A suppressed address (Cloudflare suppresses an address
//     after a hard bounce or a spam complaint; Void email exposes no bounce events, so the send
//     refusal is how Remy ID learns of one) asks for another address or sign-in method; the daily
//     quota, a refused sender or a missing binding say "could not send". Audited as failed with the
//     Cloudflare code, and logged as an error so operators see it.
// The queue message carries the code encrypted with BETTER_AUTH_SECRET (the queue never holds a
// usable code, as D1 stores it hashed), and the consumer sends only while that code is still the
// person's current, unexpired one: a newer code, or a used one, drops the retry.
//
// The same email and queue carry the code that confirms a new address (account.email.change.start,
// src/lib/email-change.ts): its purpose line says so, and its Better Auth identifier is
// `change-email-otp-<user id>:<new address>`, which the message names.
//
// src/auth.ts loads this module with `await import()`: it reads @auth-schema, which Void generates
// from src/auth.ts.
import { verificationTable } from "@auth-schema";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { requestLocal } from "void";
import type { QueueBatch } from "void";
import { db, desc, eq } from "void/db";
import { sendEmail } from "void/email";
import type { SendEmailErrorCode, SendEmailResult } from "void/email";
import { logger } from "void/log";
import { m } from "../../paraglide/messages.js";
import { logAudit } from "../admin/audit";
import type { RequestMeta } from "../admin/audit";
import { baseLocale, savedLocale } from "../shared/locale";
import type { Locale } from "../shared/locale";
import { queueProducer } from "../shared/queue-producer";
import { readStringProp } from "../setup/setup-spec";

/** Waits before each queued retry: about 7.7 minutes in all, inside the code's 10. */
export const CODE_RETRY_DELAYS_S = [10, 30, 60, 120, 240] as const;
/** A retry is not sent when less than this is left of the code's life (it would arrive dead). */
export const CODE_MIN_LIFE_MS = 60_000;

/** Audit actions (the existing ones: "failed" counts as a failure). */
export const CODE_AUDIT = {
  sent: "auth.otp_sent",
  failed: "auth.otp_send_failed",
  notSent: "auth.otp_not_sent",
} as const;

/** Error codes the sign-in page tells apart (src/lib/i18n.ts authErrorText shows their message). */
export const CODE_SEND_ERROR = {
  undeliverable: "EMAIL_UNDELIVERABLE",
  failed: "EMAIL_SEND_FAILED",
} as const;

// ---------------------------------------------------------------------------------------------
// What a send's failure means
// ---------------------------------------------------------------------------------------------

/**
 * retry: worth trying again in seconds. bounced: Cloudflare will not send to this address (hard
 * bounce or complaint). quota: the day's sending is used up. refused: anything else Cloudflare or
 * Void refused (sender, binding, message): retrying would not help.
 */
export type SendFailureKind = "retry" | "bounced" | "quota" | "refused";

export interface SendFailure {
  kind: SendFailureKind;
  /** Cloudflare's E_* code when it gave one, otherwise Void's code. */
  code: string;
  message: string;
}

/** Cloudflare Email Sending's binding codes that decide by themselves. */
const PROVIDER_KINDS: Readonly<Record<string, SendFailureKind>> = {
  E_RECIPIENT_SUPPRESSED: "bounced",
  E_DELIVERY_FAILED: "bounced",
  E_DAILY_LIMIT_EXCEEDED: "quota",
  E_RATE_LIMIT_EXCEEDED: "retry",
  E_INTERNAL_SERVER_ERROR: "retry",
  E_TEMPORARY_AUTHENTICATION_ERROR: "retry",
};

/** Void's codes (guide/email/sending.md "Result and errors"). */
const VOID_KINDS: Readonly<Record<SendEmailErrorCode, SendFailureKind>> = {
  BINDING_MISSING: "refused",
  INVALID_FROM: "refused",
  INVALID_TO: "refused",
  UNVERIFIED_DESTINATION: "refused",
  MIME_ERROR: "refused",
  QUOTA_EXCEEDED: "quota",
  IDEMPOTENCY_CONFLICT: "refused",
  PLATFORM_REQUIRED: "refused",
  OUTCOME_UNKNOWN: "retry",
  UPSTREAM_ERROR: "retry",
};

/** The `E_*` code Cloudflare's binding threw, which Void keeps as the error's `cause`. */
function providerCode(cause: unknown): string | null {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) {
    return null;
  }
  const code: unknown = cause.code;
  return typeof code === "string" && /^E_[A-Z_]+$/.test(code) ? code : null;
}

function clip(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * What a sendEmail result means for a sign-in code: null when Cloudflare accepted it. Void folds
 * Cloudflare's codes into its own (rate and daily limits are both QUOTA_EXCEEDED; a suppressed
 * address is OUTCOME_UNKNOWN), so the E_* code under it decides when there is one. An E_* code
 * Remy ID doesn't list is a refusal: Cloudflare said no, so the mail did not leave.
 */
export function classifySendResult(result: SendEmailResult): SendFailure | null {
  if (result.ok) {
    return null;
  }
  let error: { code: SendEmailErrorCode; message: string; cause?: unknown } = {
    code: "UPSTREAM_ERROR",
    message: "email: no delivery result",
  };
  if ("error" in result) {
    error = result.error;
  } else {
    for (const delivery of result.deliveries) {
      if (!delivery.ok) {
        error = delivery.error;
        break;
      }
    }
  }
  const provider = providerCode(error.cause);
  const kind = provider
    ? (PROVIDER_KINDS[provider] ??
      (error.code === "OUTCOME_UNKNOWN" ? "refused" : VOID_KINDS[error.code]))
    : VOID_KINDS[error.code];
  return { kind, code: provider ?? error.code, message: clip(error.message) };
}

// ---------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------

/** What a code is for: signing in, or confirming a new address for the account. */
export type CodePurpose = "sign-in" | "change-email";

/** The email's words, in the language of the screen the code was asked from (plans/languages.md). */
export function codeEmail(
  otp: string,
  locale: Locale,
  purpose: CodePurpose = "sign-in",
): { subject: string; text: string } {
  return {
    subject: m.email_otp_subject({ otp }, { locale }),
    text: m.email_otp_body(
      {
        otp,
        purpose:
          purpose === "change-email"
            ? m.email_otp_purpose_change_email({}, { locale })
            : m.email_otp_purpose_sign_in({}, { locale }),
      },
      { locale },
    ),
  };
}

/** One send from void.config.ts's `email.from`; null when Cloudflare accepted it. */
async function sendCodeEmail(
  email: string,
  otp: string,
  locale: Locale,
  purpose: CodePurpose = "sign-in",
): Promise<SendFailure | null> {
  try {
    return classifySendResult(await sendEmail({ to: email, ...codeEmail(otp, locale, purpose) }));
  } catch (error) {
    // sendEmail reports failures in its result; a throw is a bug or the runtime failing.
    return {
      kind: "retry",
      code: "UPSTREAM_ERROR",
      message: clip(error instanceof Error ? error.message : String(error)),
    };
  }
}

/** What the request's send did, for the after hook's audit row and the page. */
export type CodeSendOutcome =
  | { kind: "sent" }
  | { kind: "test-identity" }
  | { kind: "retrying"; failure: SendFailure; delaySeconds: number }
  | { kind: "failed"; failure: SendFailure };

/** sendVerificationOTP's outcome, read by hooks.after in the same request. */
const lastSend = requestLocal<CodeSendOutcome | null>(() => null);

export function rememberCodeSend(outcome: CodeSendOutcome): void {
  lastSend.set(outcome);
}

/** The outcome sendVerificationOTP left in this request, once (null when it didn't run). */
export function takeCodeSend(): CodeSendOutcome | null {
  const outcome = lastSend.get();
  lastSend.set(null);
  return outcome;
}

/** A queued retry of one sign-in code. */
export interface SignInCodeMessage {
  /** The address, lowercase (Better Auth's identifier is `sign-in-otp-<email>`). */
  email: string;
  /** The code, encrypted with BETTER_AUTH_SECRET: the queue never holds a usable code. */
  code: string;
  locale: string;
  /** The request that asked for the code, for the audit rows the retries write. */
  meta: RequestMeta;
  /** Send attempts made before the queue (the request's). */
  attempts: number;
  /** A code confirming a new address (absent: a sign-in code, as every message before it was). */
  purpose?: CodePurpose;
  /** Better Auth's identifier of the code (absent: `sign-in-otp-<email>`). */
  identifier?: string;
}

/** The verification row a queued code is checked against (Better Auth's emailOTP identifiers). */
function codeIdentifier(message: { email: string; identifier?: string }): string {
  return message.identifier ?? `sign-in-otp-${message.email.toLowerCase()}`;
}

/**
 * Sends a sign-in code from the request and says what happened. A passing failure is queued for
 * retries when there is a queue and a secret to encrypt the code with; otherwise it is reported as
 * failed, so the person is never told a code is coming when nothing will send it.
 */
export async function sendSignInCode(input: {
  email: string;
  otp: string;
  locale: Locale;
  secret: string;
  meta: RequestMeta;
  /** A code confirming a new address, with its Better Auth identifier. */
  purpose?: CodePurpose;
  identifier?: string;
}): Promise<CodeSendOutcome> {
  const purpose = input.purpose ?? "sign-in";
  const failure = await sendCodeEmail(input.email, input.otp, input.locale, purpose);
  if (!failure) {
    return { kind: "sent" };
  }
  if (failure.kind !== "retry") {
    logger.error("remy-id: sign-in code email refused", { code: failure.code, kind: failure.kind });
    return { kind: "failed", failure };
  }
  const queue = queueProducer("sign-in-codes");
  if (!queue || !input.secret) {
    logger.error("remy-id: sign-in code email failed and no queue can retry it", {
      code: failure.code,
    });
    return { kind: "failed", failure };
  }
  const delaySeconds = CODE_RETRY_DELAYS_S[0];
  try {
    await queue.send(
      {
        email: input.email.toLowerCase(),
        code: await symmetricEncrypt({ key: input.secret, data: input.otp }),
        locale: input.locale,
        meta: input.meta,
        attempts: 1,
        ...(purpose === "sign-in" ? null : { purpose }),
        ...(input.identifier ? { identifier: input.identifier } : null),
      } satisfies SignInCodeMessage,
      { delaySeconds },
    );
  } catch (error) {
    // The queue refused, or encrypting failed: no retry will come, so say it failed.
    logger.error("remy-id: the sign-in-codes queue refused a retry", { error });
    return { kind: "failed", failure };
  }
  return { kind: "retrying", failure, delaySeconds };
}

/** The audit row for the request's outcome (`failed`: Better Auth's endpoint itself failed). */
export function codeSendAudit(
  outcome: CodeSendOutcome | null,
  endpointFailed: boolean,
): { action: string; detail: string } {
  if (endpointFailed) {
    return { action: CODE_AUDIT.failed, detail: "Failed to send sign-in code" };
  }
  switch (outcome?.kind) {
    case "sent":
      return { action: CODE_AUDIT.sent, detail: "Sent 6-digit sign-in code" };
    case "test-identity":
      return {
        action: CODE_AUDIT.sent,
        detail: "Test identity: no email sent, signs in with the published test code",
      };
    case "retrying":
      return {
        action: CODE_AUDIT.failed,
        detail: `Sign-in code email not sent yet (${outcome.failure.code}): retrying in ${outcome.delaySeconds}s`,
      };
    case "failed":
      return {
        action: CODE_AUDIT.failed,
        detail: `${failureWords(outcome.failure)} (${outcome.failure.code})`,
      };
    default:
      return { action: CODE_AUDIT.notSent, detail: "No sign-in code email was sent" };
  }
}

function failureWords(failure: SendFailure): string {
  switch (failure.kind) {
    case "bounced":
      return "Sign-in code not sent: Cloudflare suppresses this address (a hard bounce or a spam complaint)";
    case "quota":
      return "Sign-in code not sent: the email sending quota is used up";
    case "refused":
      return "Sign-in code not sent: Cloudflare refused it";
    default:
      return "Sign-in code not sent";
  }
}

/** The page's error for a failed send, in its language; null when the page should move on. */
export function codeSendError(
  outcome: CodeSendOutcome | null,
  locale: Locale,
): { status: "BAD_REQUEST" | "SERVICE_UNAVAILABLE"; code: string; message: string } | null {
  if (outcome?.kind !== "failed") {
    return null;
  }
  return outcome.failure.kind === "bounced"
    ? {
        status: "BAD_REQUEST",
        code: CODE_SEND_ERROR.undeliverable,
        message: m.code_send_bounced({}, { locale }),
      }
    : {
        status: "SERVICE_UNAVAILABLE",
        code: CODE_SEND_ERROR.failed,
        message: m.code_send_failed({}, { locale }),
      };
}

// ---------------------------------------------------------------------------------------------
// The `sign-in-codes` queue (src/queues/sign-in-codes.ts)
// ---------------------------------------------------------------------------------------------

/** Better Auth's hashed code: base64url(SHA-256(code)), no padding (email-otp's defaultKeyHasher). */
async function hashCode(otp: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(otp)),
  );
  let binary = "";
  for (const byte of digest) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * When `otp` is still the person's current, unexpired sign-in code, its expiry (ms); otherwise null
 * (a newer code replaced it, it was used, or it expired). Read on the primary: Better Auth has just
 * written the row, and a stale read would drop a live retry or send a dead code.
 */
export async function currentCodeExpiry(
  email: string,
  otp: string,
  now: number,
  identifier: string = codeIdentifier({ email }),
): Promise<number | null> {
  const row = await db
    .select({ value: verificationTable.value, expiresAt: verificationTable.expiresAt })
    .from(verificationTable)
    .where(eq(verificationTable.identifier, identifier))
    .orderBy(desc(verificationTable.createdAt))
    .get();
  if (!row) {
    return null;
  }
  const expiresAt = row.expiresAt.getTime();
  if (expiresAt <= now) {
    return null;
  }
  const colon = row.value.lastIndexOf(":");
  const stored = colon === -1 ? row.value : row.value.slice(0, colon);
  return stored === (await hashCode(otp)) ? expiresAt : null;
}

export interface CodeRetryRun {
  sent: number;
  retrying: number;
  failed: number;
  /** A newer code, a used one, or an expired one: nothing to send. */
  dropped: number;
}

/**
 * The `sign-in-codes` consumer: sends each queued code again while it is still current. Accepted:
 * audited as sent on attempt N. A passing failure with time left: retried after the next
 * CODE_RETRY_DELAYS_S step (logged, not audited, so an email outage writes one failure row per code
 * and not one per attempt). Otherwise: audited as given up.
 */
export async function retrySignInCodes(
  batch: QueueBatch<SignInCodeMessage>,
  env: unknown,
  options: { now?: () => number } = {},
): Promise<CodeRetryRun> {
  const clock = options.now ?? (() => Date.now());
  const run: CodeRetryRun = { sent: 0, retrying: 0, failed: 0, dropped: 0 };
  const secret = readStringProp(env, "BETTER_AUTH_SECRET");
  for (const message of batch.messages) {
    const body = message.body;
    // The request made `body.attempts`; this delivery is the queue's `message.attempts`th.
    const attempt = body.attempts + message.attempts;
    const audit = (action: string, detail: string) =>
      logAudit({ action, actorEmail: body.email, target: "email-otp", detail, meta: body.meta });
    let otp: string;
    try {
      otp = await symmetricDecrypt({ key: secret, data: body.code });
    } catch {
      // BETTER_AUTH_SECRET changed since the code was queued: the code can't be read, nor used.
      run.failed++;
      await audit(CODE_AUDIT.failed, "Gave up sending a sign-in code: it can't be decrypted");
      message.ack();
      continue;
    }
    try {
      const expiresAt = await currentCodeExpiry(body.email, otp, clock(), codeIdentifier(body));
      if (expiresAt === null) {
        run.dropped++;
        message.ack();
        continue;
      }
      const locale = savedLocale(body.locale) ?? baseLocale;
      const failure = await sendCodeEmail(body.email, otp, locale, body.purpose ?? "sign-in");
      if (!failure) {
        run.sent++;
        await audit(
          CODE_AUDIT.sent,
          body.purpose === "change-email"
            ? `Sent the 6-digit code confirming a new address on attempt ${attempt}`
            : `Sent 6-digit sign-in code on attempt ${attempt}`,
        );
        message.ack();
        continue;
      }
      const delay = CODE_RETRY_DELAYS_S[message.attempts];
      if (
        failure.kind === "retry" &&
        delay !== undefined &&
        expiresAt - clock() - delay * 1000 >= CODE_MIN_LIFE_MS
      ) {
        run.retrying++;
        logger.warn("remy-id: sign-in code retry failed", { attempt, code: failure.code });
        message.retry({ delaySeconds: delay });
        continue;
      }
      run.failed++;
      await audit(
        CODE_AUDIT.failed,
        `Gave up sending a sign-in code after ${attempt} attempts (${failure.code})`,
      );
      message.ack();
    } catch (error) {
      // D1 or the runtime failed: try again shortly; Cloudflare's maxRetries bounds this.
      logger.error("remy-id: a sign-in code retry failed to run", { error });
      message.retry({ delaySeconds: CODE_RETRY_DELAYS_S[0] });
    }
  }
  return run;
}
