// Runtime switches the Worker keeps in D1 (not Worker secrets), so admins and agents can flip them
// through oRPC (`setup.remove` / `setup.restore`) without a deploy or a terminal.
// Today: whether 6-digit email sign-in codes are on. Read by src/auth.ts (rejects the email-OTP
// endpoints when off), /api/config (the sign-in page hides the email form) and `setup.status`.
import type { D1DatabaseLike } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";

const CREATE_SETTING_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS runtime_setting (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updatedAt INTEGER NOT NULL,
  updatedBy TEXT
)`;

export const EMAIL_OTP_SETTING_KEY = "email_otp_enabled";

/** Shown to anyone who tries an email-OTP endpoint while codes are off. */
export const EMAIL_OTP_OFF_MESSAGE =
  "Email sign-in codes are turned off. Use another sign-in option, or ask a Remy admin.";

/** Writes only (rare): reads treat a missing table as "never changed". The migration creates it too. */
async function ensureTable(db: D1DatabaseLike): Promise<void> {
  await db.prepare(CREATE_SETTING_TABLE_SQL).all();
}

/**
 * Better Auth paths served by the emailOTP plugin: `/email-otp/*`, `/sign-in/email-otp` and
 * `/forget-password/email-otp`. All of them are refused while email codes are off.
 */
export function isEmailOtpPath(path: string): boolean {
  return path.startsWith("/email-otp/") || path.endsWith("/email-otp");
}

/**
 * True unless an admin turned email codes off. No row or table (fresh install), no database or a
 * read error all mean "on": email codes are the default way in, and without D1 nobody can sign in
 * anyway. One D1 read per call (the sign-in endpoints and /api/config call it).
 */
export async function isEmailOtpEnabled(db: D1DatabaseLike | undefined): Promise<boolean> {
  if (!db) {
    return true;
  }
  try {
    const row = await db
      .prepare("SELECT value FROM runtime_setting WHERE key = ?")
      .bind(EMAIL_OTP_SETTING_KEY)
      .first<{ value: string }>();
    return row?.value !== "off";
  } catch {
    return true;
  }
}

/**
 * Turns email codes on or off (audited). Returns false when it was already in that state, so
 * callers can say "nothing to do" instead of pretending they changed something.
 */
export async function setEmailOtpEnabled(
  db: D1DatabaseLike,
  enabled: boolean,
  actorEmail: string,
  meta: RequestMeta,
): Promise<boolean> {
  const before = await isEmailOtpEnabled(db);
  if (before === enabled) {
    return false;
  }
  await ensureTable(db);
  await db
    .prepare(
      `INSERT INTO runtime_setting (key, value, updatedAt, updatedBy)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt,
         updatedBy = excluded.updatedBy`,
    )
    .bind(EMAIL_OTP_SETTING_KEY, enabled ? "on" : "off", Date.now(), actorEmail)
    .run();
  await logAudit(db, {
    action: enabled ? AUDIT_ACTIONS.emailOtpEnabled : AUDIT_ACTIONS.emailOtpDisabled,
    actorEmail,
    target: "email-otp",
    detail: enabled
      ? "Turned 6-digit email sign-in codes back on (setup restore)"
      : "Turned 6-digit email sign-in codes off (setup remove)",
    meta,
  });
  return true;
}
