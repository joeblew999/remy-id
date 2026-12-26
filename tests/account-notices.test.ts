// Security notices to the person (server/lib/account-notices.ts): their words in every kind and
// language (no link, no code, the help line, the time in UTC), the send after the response that
// never fails the change, and the retries on the `sign-in-codes` queue. Which changes send which
// notice, through the real procedures and Better Auth, is tests/account-methods.test.ts ("security
// emails to the person"). Cloudflare's answers are made as tests/sign-in-code-email.test.ts makes
// them: a binding that throws Cloudflare's rate limit (a passing failure), or Void's test sink.
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  NOTICE_RETRY_DELAYS_S,
  deliverNotice,
  isNoticeMessage,
  noticeEmail,
  noticeTime,
  retryAccountNotices,
  tellPerson,
} from "../server/lib/account/account-notices";
import type { AccountNotice, AccountNoticeMessage } from "../server/lib/account/account-notices";
import { rows, setupTestEnv } from "./_env";
import { Mailbox } from "./auth-harness";
import { FakeQueue, batchOf, bindQueue } from "./_fake-queue";

const PERSON = "somchai@example.com";
const AT = Date.UTC(2026, 11, 24, 14, 5);

const fx = setupTestEnv({ ADMIN_EMAILS: "admin@remy-id.test" });
const undo: Array<() => void> = [];

afterEach(() => {
  undo.splice(0).forEach((fn) => fn());
});

function mailbox(): Mailbox {
  const mail = new Mailbox();
  undo.push(() => mail.dispose());
  return mail;
}

function noticeQueue(): FakeQueue<AccountNoticeMessage> {
  const queue = new FakeQueue<AccountNoticeMessage>();
  undo.push(bindQueue(fx, "QUEUE_SIGN_IN_CODES", queue));
  return queue;
}

/** A SEND_EMAIL binding answering Cloudflare's rate limit: a passing failure. Returns the undo. */
function rateLimitedEmail(): () => void {
  const unbind = bindQueue(fx, "SEND_EMAIL", {
    send: async () => {
      throw Object.assign(new Error("rate limited"), { code: "E_RATE_LIMIT_EXCEEDED" });
    },
  });
  undo.push(unbind);
  return unbind;
}

const NOTICES: ReadonlyArray<AccountNotice> = [
  {
    kind: "email-changed",
    to: PERSON,
    email: "new@example.com",
    previous: PERSON,
    locale: "en",
    at: AT,
  },
  { kind: "method-connected", to: PERSON, email: PERSON, provider: "google", locale: "en", at: AT },
  { kind: "method-removed", to: PERSON, email: PERSON, provider: "apple", locale: "en", at: AT },
  { kind: "deleted", to: PERSON, email: PERSON, by: "self", locale: "en", at: AT },
  { kind: "deleted", to: PERSON, email: PERSON, by: "staff", locale: "en", at: AT },
  { kind: "merged", to: PERSON, email: PERSON, into: "kept@example.com", locale: "en", at: AT },
];

describe("the words", () => {
  it("say what happened and when, in UTC, with the help line and never a link or a code", () => {
    const subjects = NOTICES.map((notice) => noticeEmail(notice).subject);
    expect(subjects).toEqual([
      "The email address of your Remy ID account was changed",
      "Google was connected to your Remy ID account",
      "Apple was disconnected from your Remy ID account",
      "Your Remy ID account was deleted",
      "Your Remy ID account was deleted",
      "Your Remy ID account was merged into another account",
    ]);
    const when = noticeTime(AT, "en");
    expect(when).toContain("2026");
    expect(when).toContain("UTC");
    for (const notice of NOTICES) {
      const { text } = noticeEmail(notice);
      expect(text, notice.kind).toContain(when);
      expect(text, notice.kind).not.toMatch(/https?:\/\/|www\.|\d{6}/);
      expect(text, notice.kind).toContain("contact an administrator");
      expect(text.split("\n\n").at(-1), notice.kind).toBe(
        "This is an automatic security notice. Remy ID never asks for your sign-in code, and its security notices never contain a link.",
      );
    }
    expect(noticeEmail(NOTICES[0]).text).toContain(
      `changed from ${PERSON} to new@example.com on ${when}.`,
    );
    // A change the person can undo says what to check; a deletion by staff only where to ask.
    expect(noticeEmail(NOTICES[1]).text).toContain("If you didn't make this change");
    expect(noticeEmail(NOTICES[3]).text).toContain("If you didn't delete your account");
    expect(noticeEmail(NOTICES[4]).text).toContain("An administrator deleted your Remy ID account");
    expect(noticeEmail(NOTICES[4]).text).not.toContain("If you didn't");
    expect(noticeEmail(NOTICES[5]).text).toContain("into the account for kept@example.com");
  });

  it("are in the person's language, with its own date (Thai, Arabic, and English for an unknown one)", () => {
    const connected = NOTICES[1];
    const thai = noticeEmail({ ...connected, locale: "th" });
    expect(thai.subject).toContain("Google");
    expect(thai.subject).not.toBe(noticeEmail(connected).subject);
    expect(thai.text).toContain(noticeTime(AT, "th"));
    expect(noticeTime(AT, "th")).not.toBe(noticeTime(AT, "en"));
    // Arabic keeps Western digits, as its messages do (server/lib/i18n.ts intlLocale).
    expect(noticeTime(AT, "ar")).toMatch(/2026/);
    expect(noticeEmail({ ...connected, locale: "xx" })).toEqual(noticeEmail(connected));
  });
});

describe("sending", () => {
  it("goes out after the response; a test identity on a Remy ID with test sign-in gets nothing", async () => {
    const mail = mailbox();
    await fx.run(() => {
      tellPerson({ env: fx.env, now: AT }, "en", [
        { kind: "method-connected", to: PERSON, email: PERSON, provider: "google" },
      ]);
    });
    expect(mail.sent.map((sent) => [sent.to, sent.subject])).toEqual([
      [PERSON, "Google was connected to your Remy ID account"],
    ]);

    mail.clear();
    const tester = "player-1@remysport.test";
    await fx.run(() => {
      tellPerson({ env: { ...fx.env, TEST_SIGN_IN: "on" }, now: AT }, "en", [
        { kind: "deleted", to: tester, email: tester, by: "self" },
      ]);
      // Without test sign-in a `.test` address is mailed like any other (local Remy IDs, tests).
      tellPerson({ env: fx.env, now: AT }, "en", [
        { kind: "deleted", to: tester, email: tester, by: "self" },
      ]);
    });
    expect(mail.sent.map((sent) => sent.to)).toEqual([tester]);
  });

  it("a passing failure goes on the sign-in-codes queue; nothing failing ever throws", async () => {
    rateLimitedEmail();
    const queue = noticeQueue();
    const notice = NOTICES[1];
    expect(await fx.run(() => deliverNotice(notice))).toBe("queued");
    expect(queue.take()).toEqual([
      { body: { notice, attempts: 1 }, delaySeconds: NOTICE_RETRY_DELAYS_S[0] },
    ]);

    // The queue refusing too: logged, never thrown into the change that asked.
    queue.refuse = true;
    expect(await fx.run(() => deliverNotice(notice))).toBe("failed");
    await fx.run(() => {
      expect(() =>
        tellPerson({ env: fx.env }, "en", [
          { kind: "method-removed", to: PERSON, email: PERSON, provider: "google" },
        ]),
      ).not.toThrow();
    });
  });

  it("a lasting failure (no email binding) is not queued", async () => {
    const queue = noticeQueue();
    expect(await fx.run(() => deliverNotice(NOTICES[3]))).toBe("failed");
    expect(queue.take()).toEqual([]);
  });
});

describe("retries on the sign-in-codes queue", () => {
  const body: AccountNoticeMessage = { notice: NOTICES[2], attempts: 1 };

  it("are told apart from sign-in codes by their notice", () => {
    expect(isNoticeMessage(body)).toBe(true);
    expect(isNoticeMessage({ email: PERSON, code: "x", locale: "en", attempts: 1 })).toBe(false);
  });

  it("send once Cloudflare is back", async () => {
    const mail = mailbox();
    const { batch, decisions } = batchOf("remy-id-sign-in-codes", [body]);
    expect(await fx.run(() => retryAccountNotices(batch.messages))).toEqual({
      sent: 1,
      retrying: 0,
      failed: 0,
    });
    expect(decisions).toEqual([{ index: 0, ack: true }]);
    expect(mail.sent.map((sent) => sent.subject)).toEqual([
      "Apple was disconnected from your Remy ID account",
    ]);
  });

  it("wait for the next step while one is left, then give up and audit it", async () => {
    rateLimitedEmail();
    const second = batchOf("remy-id-sign-in-codes", [body], 1);
    expect(await fx.run(() => retryAccountNotices(second.batch.messages))).toMatchObject({
      retrying: 1,
    });
    expect(second.decisions).toEqual([{ index: 0, retry: NOTICE_RETRY_DELAYS_S[1] }]);

    const last = batchOf("remy-id-sign-in-codes", [body], NOTICE_RETRY_DELAYS_S.length);
    expect(await fx.run(() => retryAccountNotices(last.batch.messages))).toMatchObject({
      failed: 1,
    });
    expect(last.decisions).toEqual([{ index: 0, ack: true }]);
    const audited = await rows<{ detail: string }>(
      fx.db,
      "SELECT action, actorEmail, target, detail, status FROM audit_log",
    );
    expect(audited).toMatchObject([
      { action: "account.notice_email_failed", actorEmail: null, target: PERSON, status: "failed" },
    ]);
    // In Node, Void can't load cloudflare:email and answers UPSTREAM_ERROR before the binding's E_*.
    expect(audited[0]?.detail).toMatch(
      new RegExp(
        `^Gave up sending the method-removed notice after ${NOTICE_RETRY_DELAYS_S.length + 1} attempts \\((?:E_RATE_LIMIT_EXCEEDED|UPSTREAM_ERROR)\\)$`,
      ),
    );
  });
});
