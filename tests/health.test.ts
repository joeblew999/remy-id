// Health checks (server/lib/health-spec.ts, src/lib/health.ts): counts from the audit log and the
// notice queue on Void's local D1, judged against the thresholds; the health job emails staff once
// per tripped check per cooldown (mail captured by void/email/testing); `audit.health` answers the
// same numbers to the page, the CLI and MCP.
import { call } from "@orpc/server";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { router } from "../server/app/router";
import { checkHealthAndAlert, readHealth } from "../server/lib/setup/health";
import {
  HEALTH_ALERT_COOLDOWN_MINUTES,
  HEALTH_WINDOW_MINUTES,
  judgeHealth,
} from "../server/lib/setup/health-spec";
import type { HealthCounts } from "../server/lib/setup/health-spec";
import { Mailbox } from "./auth-harness";
import { asSignedCli } from "./_callers";
import { exec, rows, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const MINUTE = 60 * 1000;

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());

const QUIET: HealthCounts = {
  signIns: 0,
  signInFailures: 0,
  codeSends: 0,
  codeSendFailures: 0,
  noticesPending: 0,
  noticesOverdue: 0,
  noticesFailed: 0,
};

function tripped(counts: Partial<HealthCounts>): Array<string> {
  return judgeHealth({ ...QUIET, ...counts })
    .filter((check) => check.tripped)
    .map((check) => check.id);
}

async function seedAudit(action: string, n: number, at: number) {
  for (let i = 0; i < n; i++) {
    await exec(
      fx.db,
      "INSERT INTO audit_log (id, action, createdAt, status) VALUES (?, ?, ?, 'success')",
      crypto.randomUUID(),
      action,
      at - i,
    );
  }
}

async function seedNotices(n: number, nextAttemptAt: number) {
  for (let i = 0; i < n; i++) {
    await exec(
      fx.db,
      `INSERT INTO security_event_delivery (id, clientId, event, subject, token, status, createdAt, nextAttemptAt)
       VALUES (?, 'app', 'account-disabled', 'sub', 'set', 'pending', ?, ?)`,
      crypto.randomUUID(),
      nextAttemptAt,
      nextAttemptAt,
    );
  }
}

describe("the thresholds", () => {
  it("a quiet window trips nothing, however bad its share", () => {
    expect(tripped({})).toEqual([]);
    expect(tripped({ signIns: 5, signInFailures: 5 })).toEqual([]);
    expect(tripped({ codeSends: 9, codeSendFailures: 9 })).toEqual([]);
  });

  it("trips at the thresholds", () => {
    expect(tripped({ signIns: 40, signInFailures: 20 })).toEqual(["sign_in_failures"]);
    expect(tripped({ signIns: 40, signInFailures: 19 })).toEqual([]);
    expect(tripped({ codeSends: 50, codeSendFailures: 10 })).toEqual(["code_send_failures"]);
    expect(tripped({ noticesPending: 200, noticesOverdue: 50, noticesFailed: 1 })).toEqual([
      "notice_backlog",
      "notice_overdue",
      "notices_failed",
    ]);
  });
});

describe("the health job and audit.health", () => {
  it("counts the window only: sign-ins, code sends, notices", async () => {
    const now = Date.now();
    await seedAudit("auth.sign_in", 10, now - MINUTE);
    await seedAudit("auth.sign_in_failed", 30, now - MINUTE);
    await seedAudit("auth.otp_sent", 3, now - MINUTE);
    // Outside the window: not counted.
    await seedAudit("auth.sign_in_failed", 100, now - (HEALTH_WINDOW_MINUTES + 1) * MINUTE);
    await seedNotices(2, now - 30 * MINUTE);
    await seedNotices(1, now + MINUTE);

    const report = await readHealth(now);
    const byId = Object.fromEntries(report.checks.map((check) => [check.id, check]));
    expect(byId.sign_in_failures).toMatchObject({ value: 75, tripped: true });
    expect(byId.sign_in_failures?.detail).toBe("30 of 40 sign-ins failed (75%)");
    expect(byId.code_send_failures).toMatchObject({ value: 0, tripped: false });
    expect(byId.notice_backlog).toMatchObject({ value: 3, tripped: false });
    expect(byId.notice_overdue).toMatchObject({ value: 2, tripped: false });
    expect(report).toMatchObject({ tripped: 1, windowMinutes: HEALTH_WINDOW_MINUTES });

    const viaRpc = await call(router.audit.health, {}, { context: asSignedCli(fx.env) });
    expect(viaRpc.checks.map((check) => [check.id, check.tripped])).toEqual(
      report.checks.map((check) => [check.id, check.tripped]),
    );
  });

  it("emails staff once per tripped check per cooldown, counts only", async () => {
    mail.clear();
    const now = Date.now();
    await seedAudit("auth.sign_in_failed", 25, now - MINUTE);
    await seedAudit("event.delivery_failed", 1, now - MINUTE);

    const first = await checkHealthAndAlert(now);
    expect([...first.alerted].sort()).toEqual(["notices_failed", "sign_in_failures"]);
    expect(first.unsent).toBeNull();
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]?.to).toBe(ADMIN);
    expect(mail.sent[0]?.subject).toContain("sign-in failure share");
    expect(mail.sent[0]?.text).toContain("25 of 25 sign-ins failed (100%)");

    // Five minutes later, still bad: no second email within the cooldown.
    const again = await checkHealthAndAlert(now + 5 * MINUTE);
    expect(again.alerted).toEqual([]);
    expect(mail.sent).toHaveLength(1);

    const alerts = await rows<{ target: string; detail: string }>(
      fx.db,
      "SELECT target, detail FROM audit_log WHERE action = 'health.alert' ORDER BY target",
    );
    expect(alerts.map((a) => a.target)).toEqual(["notices_failed", "sign_in_failures"]);
    expect(alerts[1]?.detail).toContain("Emailed 1 staff");

    // After the cooldown, still tripped (rows moved into the new window): emailed again.
    const later = now + (HEALTH_ALERT_COOLDOWN_MINUTES + 1) * MINUTE;
    await seedAudit("auth.sign_in_failed", 25, later - MINUTE);
    expect((await checkHealthAndAlert(later)).alerted).toEqual(["sign_in_failures"]);
    expect(mail.sent).toHaveLength(2);
  });

  it("all clear: no email, no audit row", async () => {
    mail.clear();
    const run = await checkHealthAndAlert(Date.now());
    expect(run).toMatchObject({ alerted: [], unsent: null });
    expect(run.report.tripped).toBe(0);
    expect(mail.sent).toHaveLength(0);
    expect(await rows(fx.db, "SELECT id FROM audit_log WHERE action = 'health.alert'")).toEqual([]);
  });
});
