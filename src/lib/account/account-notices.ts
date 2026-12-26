// Security notices to the person (plans/product.md stage 8): a plain-text email, in the person's
// language, when something about their account changes, so a takeover is noticed. The events:
//   - email-changed: the address Remy ID uses changed (account.email.use, or a new address
//     confirmed by code with account.email.change.confirm), to the old and the new.
//   - method-connected: Google or Apple was linked: from /account, by implicit linking at sign-in
//     (src/auth.ts's account create hook, skipped for an account made in the same request), or
//     moved to the kept identity by a staff merge.
//   - method-removed: a link went: account.methods.disconnect, or Apple's consent-revoked or
//     account-delete notice.
//   - passkey-added / passkey-removed: a passkey was added from /account (Better Auth's ceremony,
//     src/auth.ts's after hook) or removed (account.passkeys.remove).
//   - deleted / merged: the identity is gone: account.delete (by the person), users.delete (by
//     staff), or merged into another by users.merge.
//
// Each says what happened, when (in UTC, in the person's language), what to do if it wasn't them,
// and where to get help. The help line is its own message so that a support address can take its
// place once the operator settings have one. Never a link or a code: phishing mail looks like that,
// and the footer says so.
//
// The send never blocks or fails the change: tellPerson() hands it to waitUntil and returns. It is
// sent once there; a passing failure (Cloudflare's rate limit, a 5xx, a timeout) goes on the
// `sign-in-codes` queue (the same email path as the sign-in codes, src/queues/sign-in-codes.ts)
// and is retried after NOTICE_RETRY_DELAYS_S; a lasting failure (a suppressed address, the day's
// quota, no binding) is logged. The queue audits only a notice it gave up on.
//
// src/auth.ts loads this module with `await import()`: it reads @auth-schema, which Void generates
// from src/auth.ts.
import { userTable } from "@auth-schema";
import { requestLocal, waitUntil } from "void";
import type { QueueMessage } from "void";
import { db, eq } from "void/db";
import { sendEmail } from "void/email";
import { logger } from "void/log";
import { m } from "../../paraglide/messages.js";
import { AUDIT_ACTIONS } from "../admin/admin-catalog";
import { logAudit } from "../admin/audit";
import { remyIdEnv } from "../shared/env";
import { intlLocale } from "../shared/i18n";
import { baseLocale, savedLocale } from "../shared/locale";
import type { Locale } from "../shared/locale";
import { queueProducer } from "../shared/queue-producer";
import { readStringProp } from "../setup/setup-spec";
import { classifySendResult } from "../auth/sign-in-code-email";
import type { SendFailure } from "../auth/sign-in-code-email";
import { PROVIDER_NAME } from "../auth/sign-in-method-types";
import { isTestIdentity } from "../auth/test-sign-in";

/** Waits before each queued retry: about 1.5 hours in all. A notice is late, never useless. */
export const NOTICE_RETRY_DELAYS_S = [60, 300, 900, 3600] as const;

/** What happened, with what each kind's words need. `to` is where it goes. */
export type AccountNoticeEvent =
  | { kind: "email-changed"; to: string; email: string; previous: string }
  | { kind: "method-connected" | "method-removed"; to: string; email: string; provider: string }
  | { kind: "passkey-added" | "passkey-removed"; to: string; email: string }
  | { kind: "deleted"; to: string; email: string; by: "self" | "staff" }
  | { kind: "merged"; to: string; email: string; into: string };

export type AccountNoticeKind = AccountNoticeEvent["kind"];

/** One notice as sent and queued: the event, the person's language and when it happened (ms). */
export type AccountNotice = AccountNoticeEvent & { locale: string; at: number };

/** A queued retry of one notice, on the `sign-in-codes` queue (told apart by `notice`). */
export interface AccountNoticeMessage {
  notice: AccountNotice;
  /** Send attempts made before the queue (the first, after the change). */
  attempts: number;
}

/** A message on the `sign-in-codes` queue that is a notice, not a sign-in code. */
export function isNoticeMessage(body: unknown): body is AccountNoticeMessage {
  return typeof body === "object" && body !== null && "notice" in body;
}

// ---------------------------------------------------------------------------------------------
// The words
// ---------------------------------------------------------------------------------------------

/** "24 December 2026 at 14:05 UTC" in the person's language (their digits and calendar). */
export function noticeTime(at: number, locale: Locale): string {
  return new Intl.DateTimeFormat(intlLocale(locale), {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(at);
}

/** Google and Apple keep their names in every language. */
function providerName(provider: string): string {
  return PROVIDER_NAME[provider] ?? provider;
}

/**
 * The email's words in the person's language: what happened and when, what to do if it wasn't
 * them, where to get help, and that Remy ID never asks for a code. No link, no code.
 */
export function noticeEmail(notice: AccountNotice): { subject: string; text: string } {
  const locale = savedLocale(notice.locale) ?? baseLocale;
  const o = { locale };
  const when = noticeTime(notice.at, locale);
  const checkAccount = [m.notice_if_you({}, o), m.notice_if_not_you({}, o)];
  let subject: string;
  let paragraphs: Array<string>;
  switch (notice.kind) {
    case "email-changed":
      subject = m.notice_email_changed_subject({}, o);
      paragraphs = [
        m.notice_email_changed_body({ previous: notice.previous, email: notice.email, when }, o),
        ...checkAccount,
      ];
      break;
    case "method-connected": {
      const provider = providerName(notice.provider);
      subject = m.notice_method_connected_subject({ provider }, o);
      paragraphs = [
        m.notice_method_connected_body({ provider, email: notice.email, when }, o),
        ...checkAccount,
      ];
      break;
    }
    case "method-removed": {
      const provider = providerName(notice.provider);
      subject = m.notice_method_removed_subject({ provider }, o);
      paragraphs = [
        m.notice_method_removed_body({ provider, email: notice.email, when }, o),
        ...checkAccount,
      ];
      break;
    }
    case "passkey-added":
      subject = m.notice_passkey_added_subject({}, o);
      paragraphs = [m.notice_passkey_added_body({ email: notice.email, when }, o), ...checkAccount];
      break;
    case "passkey-removed":
      subject = m.notice_passkey_removed_subject({}, o);
      paragraphs = [
        m.notice_passkey_removed_body({ email: notice.email, when }, o),
        ...checkAccount,
      ];
      break;
    case "deleted":
      subject = m.notice_deleted_subject({}, o);
      paragraphs =
        notice.by === "self"
          ? [
              m.notice_deleted_self_body({ email: notice.email, when }, o),
              m.notice_deleted_if_not_you({}, o),
            ]
          : [m.notice_deleted_staff_body({ email: notice.email, when }, o)];
      break;
    case "merged":
      subject = m.notice_merged_subject({}, o);
      paragraphs = [m.notice_merged_body({ email: notice.email, into: notice.into, when }, o)];
      break;
  }
  // Where a support address will go (operator settings): today, "contact an administrator".
  paragraphs.push(m.notice_help({}, o), m.notice_footer({}, o));
  return { subject, text: paragraphs.join("\n\n") };
}

// ---------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------

/** The person's saved language, else English. Never throws: a notice must not fail its change. */
export async function noticeLocale(userId: string): Promise<Locale> {
  try {
    const row = await db
      .select({ locale: userTable.locale })
      .from(userTable)
      .where(eq(userTable.id, userId))
      .get();
    return savedLocale(row?.locale) ?? baseLocale;
  } catch {
    return baseLocale;
  }
}

/**
 * Mail to this address reaches nobody: a test identity on a Remy ID with test sign-in on, which
 * signs in with the published code (src/lib/test-sign-in.ts), as the sign-in code email skips.
 */
function reachesNobody(env: unknown, to: string): boolean {
  return readStringProp(env, "TEST_SIGN_IN") === "on" && isTestIdentity(to, remyIdEnv(env));
}

function clip(text: string, max = 160): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** One send from void.config.ts's `email.from`; null when Cloudflare accepted it. */
async function sendNotice(notice: AccountNotice): Promise<SendFailure | null> {
  try {
    return classifySendResult(await sendEmail({ to: notice.to, ...noticeEmail(notice) }));
  } catch (error) {
    // sendEmail reports failures in its result; a throw is a bug or the runtime failing.
    return {
      kind: "retry",
      code: "UPSTREAM_ERROR",
      message: clip(error instanceof Error ? error.message : String(error)),
    };
  }
}

/** The first attempt, after the response; a passing failure goes on the queue. Never throws. */
export async function deliverNotice(notice: AccountNotice): Promise<"sent" | "queued" | "failed"> {
  try {
    const failure = await sendNotice(notice);
    if (!failure) {
      return "sent";
    }
    if (failure.kind === "retry") {
      const queue = queueProducer("sign-in-codes");
      if (queue) {
        try {
          await queue.send({ notice, attempts: 1 }, { delaySeconds: NOTICE_RETRY_DELAYS_S[0] });
          return "queued";
        } catch (error) {
          logger.error("remy-id: the sign-in-codes queue refused an account notice", { error });
        }
      }
    }
    logger.error("remy-id: account notice email not sent", {
      notice: notice.kind,
      code: failure.code,
      failure: failure.kind,
    });
    return "failed";
  } catch (error) {
    logger.error("remy-id: account notice failed to run", { notice: notice.kind, error });
    return "failed";
  }
}

/** Runs `work` after the response; outside a request (a script, a test) it just runs. */
function afterResponse(work: Promise<unknown>): void {
  try {
    waitUntil(work);
  } catch {
    void work;
  }
}

/**
 * Tells the person, after the response: one email per event, in `locale`, timed `now`. Returns at
 * once and never throws, so the change it reports never waits on it or fails because of it.
 */
export function tellPerson(
  ctx: { env: unknown; now?: number },
  locale: Locale,
  events: ReadonlyArray<AccountNoticeEvent>,
): void {
  try {
    const at = ctx.now ?? Date.now();
    for (const event of events) {
      if (!event.to || reachesNobody(ctx.env, event.to)) {
        continue;
      }
      afterResponse(deliverNotice({ ...event, locale, at }));
    }
  } catch (error) {
    logger.error("remy-id: could not schedule an account notice", { error });
  }
}

/** Identities Better Auth created in this request (src/auth.ts's user create hook). */
const createdHere = requestLocal(() => new Set<string>());

/** src/auth.ts's user create hook: this identity is new, so its first link is no news. */
export function rememberNewIdentity(userId: string): void {
  createdHere.get().add(userId);
}

/**
 * src/auth.ts's account create hook: a provider was linked to an identity that existed before this
 * request (explicitly from /account, or implicitly at sign-in with an equal, verified address). An
 * account made in the same request (a first sign-in with Google or Apple) gets no notice.
 */
export async function noticeMethodLinked(
  env: unknown,
  link: { userId: string; providerId: string },
): Promise<void> {
  if (!Object.hasOwn(PROVIDER_NAME, link.providerId) || createdHere.get().has(link.userId)) {
    return;
  }
  try {
    const user = await db
      .select({ email: userTable.email, locale: userTable.locale })
      .from(userTable)
      .where(eq(userTable.id, link.userId))
      .get();
    if (!user) {
      return;
    }
    tellPerson({ env }, savedLocale(user.locale) ?? baseLocale, [
      { kind: "method-connected", to: user.email, email: user.email, provider: link.providerId },
    ]);
  } catch (error) {
    logger.error("remy-id: could not read the account for a method notice", { error });
  }
}

// ---------------------------------------------------------------------------------------------
// Retries (the `sign-in-codes` queue, src/queues/sign-in-codes.ts)
// ---------------------------------------------------------------------------------------------

export interface NoticeRetryRun {
  sent: number;
  retrying: number;
  failed: number;
}

/**
 * Sends each queued notice again. Accepted: done. A passing failure with a step left: retried
 * after the next NOTICE_RETRY_DELAYS_S step (logged). Otherwise: audited as given up, so staff can
 * see the person wasn't told.
 */
export async function retryAccountNotices(
  messages: ReadonlyArray<QueueMessage<AccountNoticeMessage>>,
): Promise<NoticeRetryRun> {
  const run: NoticeRetryRun = { sent: 0, retrying: 0, failed: 0 };
  for (const message of messages) {
    const { notice } = message.body;
    // The request made `attempts`; this delivery is the queue's `message.attempts`th.
    const attempt = message.body.attempts + message.attempts;
    try {
      const failure = await sendNotice(notice);
      if (!failure) {
        run.sent++;
        message.ack();
        continue;
      }
      const delay = NOTICE_RETRY_DELAYS_S[message.attempts];
      if (failure.kind === "retry" && delay !== undefined) {
        run.retrying++;
        logger.warn("remy-id: account notice retry failed", { attempt, code: failure.code });
        message.retry({ delaySeconds: delay });
        continue;
      }
      run.failed++;
      await logAudit({
        action: AUDIT_ACTIONS.noticeEmailFailed,
        actorEmail: null,
        target: notice.to,
        detail: `Gave up sending the ${notice.kind} notice after ${attempt} attempts (${failure.code})`,
      });
      message.ack();
    } catch (error) {
      // The runtime failed: try again shortly; the queue's maxRetries bounds this.
      logger.error("remy-id: an account notice retry failed to run", { error });
      message.retry({ delaySeconds: NOTICE_RETRY_DELAYS_S[0] });
    }
  }
  return run;
}
