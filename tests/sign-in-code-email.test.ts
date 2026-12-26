// The sign-in code email (server/lib/sign-in-code-email.ts): the send is awaited, its real outcome is
// audited, a lasting failure is the page's error, and a passing one goes on the `sign-in-codes`
// Void queue and is retried only while the code is still the person's current one. Runs remy-id's
// REAL Better Auth config (tests/auth-harness.ts); Cloudflare's answers are made with what Void's
// own email path does in Node: no binding (BINDING_MISSING), a binding it can't reach (a passing
// failure), or void/email/testing's sink (accepted).
import { call } from "@orpc/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { SendEmailErrorCode, SendEmailResult } from "void/email";
import { accountAuthPort } from "../server/app/account-auth";
import { router } from "../server/app/router";
import { DEPLOY_TARGETS } from "../server/lib/setup/deploy-targets";
import { INSTANCE } from "../server/lib/setup/instance";
import {
  CODE_RETRY_DELAYS_S,
  classifySendResult,
  codeSendAudit,
  codeSendError,
  retrySignInCodes,
} from "../server/lib/auth/sign-in-code-email";
import type { SignInCodeMessage } from "../server/lib/auth/sign-in-code-email";
import { rows, setupTestEnv } from "./_env";
import { BASE, Browser, Mailbox, authWorld } from "./auth-harness";
import { FakeQueue, batchOf, bindQueue } from "./_fake-queue";

const ADMIN = "admin@remy-id.test";
const PERSON = "person@example.com";

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const undo: Array<() => void> = [];

afterEach(() => {
  undo.splice(0).forEach((fn) => fn());
});

/**
 * A SEND_EMAIL binding that answers Cloudflare's rate limit (in Node, Void can't load
 * cloudflare:email and answers UPSTREAM_ERROR first): a passing failure either way. Returns the undo.
 */
function unreachableEmailBinding(): () => void {
  const unbind = bindQueue(fx, "SEND_EMAIL", {
    send: async () => {
      throw Object.assign(new Error("rate limited"), { code: "E_RATE_LIMIT_EXCEEDED" });
    },
  });
  undo.push(unbind);
  return unbind;
}

/** A Browser whose mail goes nowhere: no void/email/testing sink is active, so Void really sends. */
function withoutSink(w: Awaited<ReturnType<typeof authWorld>>): Browser {
  const mail = new Mailbox();
  mail.dispose();
  return new Browser(w, mail);
}

function codeQueue(): FakeQueue<SignInCodeMessage> {
  const queue = new FakeQueue<SignInCodeMessage>();
  undo.push(bindQueue(fx, "QUEUE_SIGN_IN_CODES", queue));
  return queue;
}

function mailbox(): Mailbox {
  const mail = new Mailbox();
  undo.push(() => mail.dispose());
  return mail;
}

async function askForCode(browser: Browser): Promise<Response> {
  return browser.postJson("/email-otp/send-verification-otp", { email: PERSON, type: "sign-in" });
}

function codeAudit() {
  return rows<{ action: string; actorEmail: string; detail: string }>(
    fx.db,
    "SELECT action, actorEmail, detail FROM audit_log WHERE target = 'email-otp' ORDER BY rowid",
  );
}

const failure = (code: SendEmailErrorCode, cause?: unknown): SendEmailResult => ({
  ok: false,
  error: { code, message: code, cause },
});

describe("what a send's failure means", () => {
  it("reads Cloudflare's E_* code under Void's: bounces, quota and passing failures apart", () => {
    expect(classifySendResult({ ok: true, ids: [] })).toBeNull();
    const kinds = (
      [
        // Void folds both limits into QUOTA_EXCEEDED: the day's quota is lasting, the rate is not.
        ["QUOTA_EXCEEDED", { code: "E_DAILY_LIMIT_EXCEEDED" }],
        ["QUOTA_EXCEEDED", { code: "E_RATE_LIMIT_EXCEEDED" }],
        // A suppressed address (hard bounce or complaint) is OUTCOME_UNKNOWN in Void.
        ["OUTCOME_UNKNOWN", { code: "E_RECIPIENT_SUPPRESSED" }],
        ["OUTCOME_UNKNOWN", { code: "E_INTERNAL_SERVER_ERROR" }],
        // An E_* code Remy ID doesn't list is still Cloudflare saying no.
        ["OUTCOME_UNKNOWN", { code: "E_VALIDATION_ERROR" }],
        // A timeout: nobody knows; the same code twice is harmless.
        ["OUTCOME_UNKNOWN", undefined],
        ["UPSTREAM_ERROR", undefined],
        ["BINDING_MISSING", undefined],
        ["INVALID_FROM", { code: "E_SENDER_NOT_VERIFIED" }],
      ] as const
    ).map(([code, cause]) => classifySendResult(failure(code, cause)));
    expect(kinds.map((k) => k && `${k.kind}:${k.code}`)).toEqual([
      "quota:E_DAILY_LIMIT_EXCEEDED",
      "retry:E_RATE_LIMIT_EXCEEDED",
      "bounced:E_RECIPIENT_SUPPRESSED",
      "retry:E_INTERNAL_SERVER_ERROR",
      "refused:E_VALIDATION_ERROR",
      "retry:OUTCOME_UNKNOWN",
      "retry:UPSTREAM_ERROR",
      "refused:BINDING_MISSING",
      "refused:E_SENDER_NOT_VERIFIED",
    ]);
    // A per-recipient result reads the failed delivery.
    expect(
      classifySendResult({
        ok: false,
        deliveries: [
          {
            recipient: PERSON,
            ok: false,
            error: { code: "OUTCOME_UNKNOWN", message: "x", cause: { code: "E_DELIVERY_FAILED" } },
          },
        ],
      }),
    ).toMatchObject({ kind: "bounced", code: "E_DELIVERY_FAILED" });
  });

  it("a suppressed address asks for another one; any other lasting failure says it couldn't send", () => {
    const bounced = { kind: "bounced", code: "E_RECIPIENT_SUPPRESSED", message: "" } as const;
    expect(codeSendError({ kind: "failed", failure: bounced }, "en")).toMatchObject({
      status: "BAD_REQUEST",
      code: "EMAIL_UNDELIVERABLE",
    });
    expect(codeSendAudit({ kind: "failed", failure: bounced }, false)).toEqual({
      action: "auth.otp_send_failed",
      detail: expect.stringContaining("suppresses this address"),
    });
    const quota = { kind: "quota", code: "E_DAILY_LIMIT_EXCEEDED", message: "" } as const;
    expect(codeSendError({ kind: "failed", failure: quota }, "th")).toMatchObject({
      status: "SERVICE_UNAVAILABLE",
      code: "EMAIL_SEND_FAILED",
    });
    expect(codeSendError({ kind: "sent" }, "en")).toBeNull();
  });
});

describe("asking for a code", () => {
  it("accepted: the code screen, audited as sent", async () => {
    const w = await authWorld(fx, ADMIN);
    const mail = mailbox();
    const res = await askForCode(new Browser(w, mail));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(mail.sent.map((m) => m.to)).toEqual([PERSON]);
    expect(await codeAudit()).toEqual([
      { action: "auth.otp_sent", actorEmail: PERSON, detail: "Sent 6-digit sign-in code" },
    ]);
  });

  it("refused (no way to send): the page is told, and the audit says why, not 'sent'", async () => {
    const w = await authWorld(fx, ADMIN);
    const res = await askForCode(withoutSink(w));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "EMAIL_SEND_FAILED" });
    expect(await codeAudit()).toEqual([
      {
        action: "auth.otp_send_failed",
        actorEmail: PERSON,
        detail: "Sign-in code not sent: Cloudflare refused it (BINDING_MISSING)",
      },
    ]);
  });

  it("a passing failure with no queue to retry it is a failure too, never a promise", async () => {
    unreachableEmailBinding();
    const w = await authWorld(fx, ADMIN);
    const res = await askForCode(withoutSink(w));
    expect(res.status).toBe(503);
    expect((await codeAudit()).map((a) => a.action)).toEqual(["auth.otp_send_failed"]);
  });

  it("a passing failure goes on the queue (encrypted), the page hears 'delayed', and the retry sends the live code", async () => {
    const cloudflareBack = unreachableEmailBinding();
    const queue = codeQueue();
    const w = await authWorld(fx, ADMIN);
    const browser = withoutSink(w);

    const res = await askForCode(browser);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, delayed: true });
    const [sent] = queue.take();
    expect(sent.delaySeconds).toBe(CODE_RETRY_DELAYS_S[0]);
    expect(sent.body).toMatchObject({ email: PERSON, attempts: 1, locale: "en" });
    expect(sent.body.code).not.toMatch(/^\d{6}$/);
    const [first] = await codeAudit();
    expect(first).toMatchObject({ action: "auth.otp_send_failed" });
    expect(first.detail).toContain("retrying in 10s");

    // Cloudflare is back: the queue's retry sends the same code, and it signs the person in.
    cloudflareBack();
    const mail = mailbox();
    const { batch, decisions } = batchOf("remy-id-sign-in-codes", [sent.body]);
    expect(await fx.run(() => retrySignInCodes(batch, w.env))).toEqual({
      sent: 1,
      retrying: 0,
      failed: 0,
      dropped: 0,
    });
    expect(decisions).toEqual([{ index: 0, ack: true }]);
    const otp = /\d{6}/.exec(mail.sent[0]?.text ?? "")?.[0] ?? "";
    expect((await codeAudit()).at(-1)).toMatchObject({
      action: "auth.otp_sent",
      detail: "Sent 6-digit sign-in code on attempt 2",
    });
    const signedIn = await browser.postJson("/sign-in/email-otp", { email: PERSON, otp });
    expect(signedIn.status).toBe(200);
  });

  it("the retry still failing waits for the next step, and stops on the code's clock", async () => {
    unreachableEmailBinding();
    const queue = codeQueue();
    const w = await authWorld(fx, ADMIN);
    await askForCode(withoutSink(w));
    const [sent] = queue.take();

    const second = batchOf("remy-id-sign-in-codes", [sent.body], 1);
    expect(await fx.run(() => retrySignInCodes(second.batch, w.env))).toMatchObject({
      retrying: 1,
    });
    expect(second.decisions).toEqual([{ index: 0, retry: CODE_RETRY_DELAYS_S[1] }]);

    // Nine minutes on, a further wait would leave less than a minute of the code: give up.
    const late = Date.now() + 9 * 60_000;
    const last = batchOf("remy-id-sign-in-codes", [sent.body], 2);
    expect(
      await fx.run(() => retrySignInCodes(last.batch, w.env, { now: () => late })),
    ).toMatchObject({ failed: 1 });
    expect(last.decisions).toEqual([{ index: 0, ack: true }]);
    expect((await codeAudit()).at(-1)?.detail).toContain(
      "Gave up sending a sign-in code after 3 attempts",
    );
  });

  it("a newer code drops the old one's retry: the person never gets a dead code", async () => {
    const cloudflareBack = unreachableEmailBinding();
    const queue = codeQueue();
    const w = await authWorld(fx, ADMIN);
    const browser = withoutSink(w);
    await askForCode(browser);
    const [old] = queue.take();
    await askForCode(browser);

    cloudflareBack();
    const mail = mailbox();
    const { batch, decisions } = batchOf("remy-id-sign-in-codes", [old.body]);
    expect(await fx.run(() => retrySignInCodes(batch, w.env))).toMatchObject({
      dropped: 1,
      sent: 0,
    });
    expect(decisions).toEqual([{ index: 0, ack: true }]);
    expect(mail.sent).toEqual([]);
  });
});

describe("a code for a new address (account.email.change.start)", () => {
  it("goes the same way: on the queue when Cloudflare is busy, retried with its own words and identifier", async () => {
    const w = await authWorld(fx, ADMIN);
    const signIn = mailbox();
    const browser = new Browser(w, signIn);
    expect((await browser.signIn(PERSON)).status).toBe(200);
    signIn.dispose();
    const cloudflareBack = unreachableEmailBinding();
    const queue = codeQueue();
    const headers = new Headers({
      origin: BASE,
      cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
    });
    const session = await w.auth.api.getSession({ headers });
    const NEW = "person.new@example.com";

    const started = await fx.run(() =>
      call(
        router.account.email.change.start,
        { email: NEW },
        {
          context: {
            credential: {
              kind: "session",
              user: {
                id: session?.user.id ?? "",
                email: PERSON,
                name: null,
                emailVerified: true,
              },
              sessionId: session?.session.id ?? "",
            },
            env: w.env,
            request: new Request(`${BASE}/api/rpc/account`, { method: "POST", headers }),
            auth: w.auth,
            account: accountAuthPort(w.auth, headers),
          },
        },
      ),
    );
    expect(started).toEqual({ ok: true, sentTo: NEW, delayed: true });
    const [sent] = queue.take();
    expect(sent.body).toMatchObject({
      email: NEW,
      purpose: "change-email",
      identifier: `change-email-otp-${session?.user.id}:${NEW}`,
    });

    cloudflareBack();
    const mail = mailbox();
    const { batch } = batchOf("remy-id-sign-in-codes", [sent.body]);
    expect(await fx.run(() => retrySignInCodes(batch, w.env))).toMatchObject({ sent: 1 });
    expect(mail.sent[0]).toMatchObject({ to: NEW });
    expect(mail.sent[0]?.text).toContain("confirm this email address for your Remy ID account");
  });
});

describe("the sender", () => {
  it("is each target's own, carries the service name, and is what void.config.ts sends from", () => {
    const config = readFileSync(join(import.meta.dirname, "..", "void.config.ts"), "utf8");
    expect(config).toContain("email: { from: target.sender }");
    // Each target sends from its own address (its sending subdomain), as the service; our
    // instance's exact senders are pinned in tests/instance.test.ts.
    for (const target of Object.values(DEPLOY_TARGETS)) {
      expect(target.sender).toBe(`${INSTANCE.senderName} <${INSTANCE.service}@${target.host}>`);
    }
  });
});
