// What the health job (src/crons/health.ts, every 5 minutes) checks and when it emails staff: every
// threshold in one place. Read by src/lib/health.ts (the checks), the `audit.health` procedure (the
// card on /admin/audit, `bun run admin audit health`, the MCP `audit_health` tool) and the alert
// email. No database code here: the page and the CLI load it too.
//
// The checks read D1 only (the audit log and the notice queue): counts over the last
// HEALTH_WINDOW_MINUTES, on indexes. Rates, latency and countries live in Analytics Engine
// (src/lib/metrics.ts), queried as plans/metrics-and-keys.md says.

/** How far back the counts look. */
export const HEALTH_WINDOW_MINUTES = 15;

/** One email per tripped check per this long (the `health.alert` audit rows are the record). */
export const HEALTH_ALERT_COOLDOWN_MINUTES = 60;

export const HEALTH_CHECK_IDS = [
  "sign_in_failures",
  "code_send_failures",
  "notice_backlog",
  "notice_overdue",
  "notices_failed",
] as const;
export type HealthCheckId = (typeof HEALTH_CHECK_IDS)[number];

export interface HealthRule {
  label: string;
  /** Trips at this value or more. */
  threshold: number;
  /** Only judged once this many attempts are in the window (for a share). */
  minAttempts?: number;
  /** What tripping means and where to look, in the alert email and on the card. */
  advice: string;
}

/** Sensible defaults for a busy provider; a quiet window never trips a share. */
export const HEALTH_RULES: Record<HealthCheckId, HealthRule> = {
  sign_in_failures: {
    label: "Sign-in failure share",
    // Percent of finished sign-ins (code, Google, Apple) that failed.
    threshold: 50,
    minAttempts: 20,
    advice:
      "Half or more of the sign-ins in the window failed: a provider is down, codes don't arrive, or someone is guessing codes. Look at /admin/audit (Failures) and the auth dashboard.",
  },
  code_send_failures: {
    label: "Code sends failing",
    // Percent of code sends that failed, judged once there are 10 failures or more.
    threshold: 20,
    minAttempts: 10,
    advice:
      "Sign-in code emails are failing (quota, refused, bounced or Cloudflare down): people can't sign in with a code. Check `bun run email:status` and the auth.otp_send_failed rows on /admin/audit.",
  },
  notice_backlog: {
    label: "Notices waiting",
    threshold: 200,
    advice:
      "Many notices to apps are waiting (disabled, deleted or merged identities): an app's endpoint is down or the notice job isn't running. Look at Notices to apps on /admin/audit.",
  },
  notice_overdue: {
    label: "Notices overdue",
    threshold: 50,
    advice:
      "Notices are waiting past their retry time: the notice job (every 5 minutes) is not keeping up or not running. Check the Worker's cron runs in Cloudflare.",
  },
  notices_failed: {
    label: "Notices given up",
    threshold: 1,
    advice:
      "A notice to an app failed for 24 hours and was given up: that app still thinks a disabled or deleted identity is fine. Tell its owner; Notices to apps on /admin/audit has the error.",
  },
};

/** A notice still pending this long after its retry time is overdue. */
export const NOTICE_OVERDUE_MINUTES = 15;

/** The counts a health check reads (src/lib/health.ts). */
export interface HealthCounts {
  signIns: number;
  signInFailures: number;
  codeSends: number;
  codeSendFailures: number;
  noticesPending: number;
  noticesOverdue: number;
  noticesFailed: number;
}

export interface HealthCheck {
  id: HealthCheckId;
  label: string;
  /** A share in percent, or a count. */
  value: number;
  unit: "percent" | "count";
  threshold: number;
  tripped: boolean;
  /** "12 of 40 sign-ins failed (30%)". */
  detail: string;
}

function share(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 100) : 0;
}

/** Judges the counts against HEALTH_RULES (pure: tests and the page call it too). */
export function judgeHealth(counts: HealthCounts): Array<HealthCheck> {
  const rule = HEALTH_RULES;
  const signInShare = share(counts.signInFailures, counts.signIns);
  const codeShare = share(counts.codeSendFailures, counts.codeSends);
  return [
    {
      id: "sign_in_failures",
      label: rule.sign_in_failures.label,
      value: signInShare,
      unit: "percent",
      threshold: rule.sign_in_failures.threshold,
      tripped:
        counts.signIns >= (rule.sign_in_failures.minAttempts ?? 0) &&
        signInShare >= rule.sign_in_failures.threshold,
      detail: `${counts.signInFailures} of ${counts.signIns} sign-ins failed (${signInShare}%)`,
    },
    {
      id: "code_send_failures",
      label: rule.code_send_failures.label,
      value: codeShare,
      unit: "percent",
      threshold: rule.code_send_failures.threshold,
      tripped:
        counts.codeSendFailures >= (rule.code_send_failures.minAttempts ?? 0) &&
        codeShare >= rule.code_send_failures.threshold,
      detail: `${counts.codeSendFailures} of ${counts.codeSends} code sends failed (${codeShare}%)`,
    },
    {
      id: "notice_backlog",
      label: rule.notice_backlog.label,
      value: counts.noticesPending,
      unit: "count",
      threshold: rule.notice_backlog.threshold,
      tripped: counts.noticesPending >= rule.notice_backlog.threshold,
      detail: `${counts.noticesPending} notices to apps waiting`,
    },
    {
      id: "notice_overdue",
      label: rule.notice_overdue.label,
      value: counts.noticesOverdue,
      unit: "count",
      threshold: rule.notice_overdue.threshold,
      tripped: counts.noticesOverdue >= rule.notice_overdue.threshold,
      detail: `${counts.noticesOverdue} notices more than ${NOTICE_OVERDUE_MINUTES} minutes past their retry time`,
    },
    {
      id: "notices_failed",
      label: rule.notices_failed.label,
      value: counts.noticesFailed,
      unit: "count",
      threshold: rule.notices_failed.threshold,
      tripped: counts.noticesFailed >= rule.notices_failed.threshold,
      detail: `${counts.noticesFailed} notices given up in the window`,
    },
  ];
}
