// Remy ID's health: counts from D1 judged against src/lib/health-spec.ts, read by the `audit.health`
// procedure (the card on /admin/audit, `bun run admin audit health`, the MCP `audit_health` tool)
// and by the health job (src/crons/health.ts), which emails staff (ADMIN_EMAILS) when a check trips.
//
// Two reads, both on indexes and both bounded:
// - the audit log over the last HEALTH_WINDOW_MINUTES (its createdAt index), at most COUNT_CAP rows
//   (the newest), so a flood costs the same as a quiet hour: finished sign-ins, code sends, notices
//   given up;
// - the notice queue (security_event_delivery's (status, nextAttemptAt) index): waiting, overdue.
//
// One email per tripped check per HEALTH_ALERT_COOLDOWN_MINUTES: the `health.alert` audit rows
// (target = the check) are the record, so a run that arrives twice sends once. The email carries
// counts only, never an address or an id. When the alert webhook is set up (`bun run setup alerts`,
// src/lib/alert-webhook.ts), the same alert also goes there, signed, and the row says how both went.
import { auditLog, securityEventDelivery } from "@schema";
import { and, count, db, desc, eq, gte, lte, sql } from "void/db";
import { sendEmail } from "void/email";
import { env } from "void/env";
import { logger } from "void/log";
import type { HealthReport } from "../../contract/health";
import { readAdminEmails } from "../admin/admin";
import { AUDIT_ACTIONS } from "../admin/admin-catalog";
import { logAudit } from "../admin/audit";
import {
  HEALTH_ALERT_COOLDOWN_MINUTES,
  HEALTH_RULES,
  HEALTH_WINDOW_MINUTES,
  NOTICE_OVERDUE_MINUTES,
  judgeHealth,
} from "./health-spec";
import type { HealthCheck, HealthCounts } from "./health-spec";
import { COUNT_CAP } from "../shared/paging";
import { CODE_AUDIT } from "../auth/sign-in-code-email";

const MINUTE = 60 * 1000;

/** The audit actions the checks count (written by src/auth.ts's hooks and the notice job). */
const COUNTED = {
  signIn: "auth.sign_in",
  signInFailed: "auth.sign_in_failed",
  codeSent: CODE_AUDIT.sent,
  codeFailed: CODE_AUDIT.failed,
  noticeFailed: AUDIT_ACTIONS.noticeDeliveryFailed,
} as const;

function flag(action: string) {
  return sql<number>`case when ${auditLog.action} = ${action} then 1 else 0 end`;
}

/** The counts the checks judge, as of `now`. */
export async function readHealthCounts(now: number): Promise<HealthCounts> {
  const since = now - HEALTH_WINDOW_MINUTES * MINUTE;
  // The newest COUNT_CAP rows of the window, walked on (createdAt, id); flags summed outside.
  const recent = db
    .select({
      signIn: flag(COUNTED.signIn).as("signIn"),
      signInFailed: flag(COUNTED.signInFailed).as("signInFailed"),
      codeSent: flag(COUNTED.codeSent).as("codeSent"),
      codeFailed: flag(COUNTED.codeFailed).as("codeFailed"),
      noticeFailed: flag(COUNTED.noticeFailed).as("noticeFailed"),
    })
    .from(auditLog)
    .where(gte(auditLog.createdAt, since))
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(COUNT_CAP)
    .as("recent");
  const [[audit], [pending], [overdue]] = await db.batch([
    db
      .select({
        signIn: sql<number | null>`sum(${recent.signIn})`,
        signInFailed: sql<number | null>`sum(${recent.signInFailed})`,
        codeSent: sql<number | null>`sum(${recent.codeSent})`,
        codeFailed: sql<number | null>`sum(${recent.codeFailed})`,
        noticeFailed: sql<number | null>`sum(${recent.noticeFailed})`,
      })
      .from(recent),
    db
      .select({ n: count() })
      .from(securityEventDelivery)
      .where(eq(securityEventDelivery.status, "pending")),
    db
      .select({ n: count() })
      .from(securityEventDelivery)
      .where(
        and(
          eq(securityEventDelivery.status, "pending"),
          lte(securityEventDelivery.nextAttemptAt, now - NOTICE_OVERDUE_MINUTES * MINUTE),
        ),
      ),
  ]);
  const signIns = Number(audit?.signIn ?? 0);
  const signInFailures = Number(audit?.signInFailed ?? 0);
  const codeSendFailures = Number(audit?.codeFailed ?? 0);
  return {
    signIns: signIns + signInFailures,
    signInFailures,
    codeSends: Number(audit?.codeSent ?? 0) + codeSendFailures,
    codeSendFailures,
    noticesPending: Number(pending?.n ?? 0),
    noticesOverdue: Number(overdue?.n ?? 0),
    noticesFailed: Number(audit?.noticeFailed ?? 0),
  };
}

/** The `audit.health` answer. */
export async function readHealth(now = Date.now()): Promise<HealthReport> {
  const checks = judgeHealth(await readHealthCounts(now));
  return {
    checkedAt: now,
    windowMinutes: HEALTH_WINDOW_MINUTES,
    tripped: checks.filter((check) => check.tripped).length,
    checks,
  };
}

/** The checks alerted within the cooldown (their `health.alert` rows). */
async function recentlyAlerted(now: number): Promise<Set<string>> {
  const rows = await db
    .select({ target: auditLog.target })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.action, AUDIT_ACTIONS.healthAlert),
        gte(auditLog.createdAt, now - HEALTH_ALERT_COOLDOWN_MINUTES * MINUTE),
      ),
    );
  return new Set(rows.flatMap((row) => (row.target ? [row.target] : [])));
}

function alertEmail(checks: Array<HealthCheck>, now: number): { subject: string; text: string } {
  const names = checks.map((check) => check.label.toLowerCase()).join(", ");
  const lines = checks.flatMap((check) => [
    `${check.label}: ${check.detail} (alerts at ${check.threshold}${check.unit === "percent" ? "%" : ""}).`,
    HEALTH_RULES[check.id].advice,
    "",
  ]);
  return {
    subject: `Remy ID health: ${names}`,
    text: [
      `Remy ID's health job found a problem in the last ${HEALTH_WINDOW_MINUTES} minutes (checked ${new Date(now).toISOString()}).`,
      "",
      ...lines,
      `Current numbers: /admin/audit, or \`bun run admin audit health\`. You get one email per problem per ${HEALTH_ALERT_COOLDOWN_MINUTES} minutes while it lasts.`,
    ].join("\n"),
  };
}

export interface HealthRun {
  report: HealthReport;
  /** The checks this run emailed staff about (tripped and not alerted within the cooldown). */
  alerted: Array<string>;
  /** Why no email went out although a check tripped: no ADMIN_EMAILS, or the send failed. */
  unsent: string | null;
}

/** The health job: reads, judges, and emails staff about checks newly tripped. */
export async function checkHealthAndAlert(now = Date.now()): Promise<HealthRun> {
  const report = await readHealth(now);
  const tripped = report.checks.filter((check) => check.tripped);
  const quiet = { report, alerted: [], unsent: null };
  if (tripped.length === 0) {
    return quiet;
  }
  const already = await recentlyAlerted(now);
  const fresh = tripped.filter((check) => !already.has(check.id));
  if (fresh.length === 0) {
    return quiet;
  }
  const staff = await readAdminEmails({ ADMIN_EMAILS: env.ADMIN_EMAILS });
  let unsent: string | null = staff.length === 0 ? "no ADMIN_EMAILS" : null;
  if (staff.length > 0) {
    try {
      const result = await sendEmail({ to: staff, ...alertEmail(fresh, now) });
      if (!result.ok) {
        unsent =
          "error" in result
            ? result.error.code
            : result.deliveries
                .filter((delivery) => !delivery.ok)
                .map((delivery) => (delivery.ok ? "" : delivery.error.code))
                .join(", ");
      }
    } catch (error) {
      unsent = error instanceof Error ? error.message : String(error);
    }
  }
  // Recorded either way: the cooldown holds even when mail is down (the log says it wasn't sent).
  await Promise.all(
    fresh.map((check) =>
      logAudit({
        action: AUDIT_ACTIONS.healthAlert,
        actorEmail: null,
        target: check.id,
        detail: `${check.label}: ${check.detail}.${unsent ? ` Email not sent: ${unsent}.` : ` Emailed ${staff.length} staff.`}`,
      }),
    ),
  );
  if (unsent) {
    logger.error("remy-id: health alert not emailed", { unsent, checks: fresh.map((c) => c.id) });
  }
  return { report, alerted: fresh.map((check) => check.id), unsent };
}
