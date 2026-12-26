// Runtime switches the Worker keeps in D1 (not Worker secrets), so admins and agents can flip them
// through oRPC (`setup.remove` / `setup.restore`) without a deploy or a terminal.
// Today: whether 6-digit email sign-in codes are on. Read by src/auth.ts (rejects the email-OTP
// endpoints when off), `public.config` (the sign-in page hides the email form) and `setup.status`.
// The table is `runtimeSetting` in @schema (created by the migrations).
import { runtimeSetting } from "@schema";
import { db, eq } from "void/db";
import { AUDIT_ACTIONS } from "../admin/admin-catalog";
import { recordAudit } from "../admin/audit";
import type { AuditNote, RequestMeta } from "../admin/audit";
import { EMAIL_OTP_CACHE_KEY, forgetSetting } from "../shared/public-cache";

export const EMAIL_OTP_SETTING_KEY = "email_otp_enabled";

/** Shown to anyone who tries an email-OTP endpoint while codes are off. */
export const EMAIL_OTP_OFF_MESSAGE =
  "Email sign-in codes are turned off. Choose another way to sign in, or contact an administrator.";

/**
 * Better Auth paths served by the emailOTP plugin: `/email-otp/*`, `/sign-in/email-otp` and
 * `/forget-password/email-otp`. All of them are refused while email codes are off.
 */
export function isEmailOtpPath(path: string): boolean {
  return path.startsWith("/email-otp/") || path.endsWith("/email-otp");
}

/**
 * True unless an admin turned email codes off. No row (fresh install), no database or a read error
 * all mean "on": email codes are the default way in, and without D1 nobody can sign in anyway.
 * One D1 read per call (the sign-in endpoints and `public.config` call it).
 */
export async function isEmailOtpEnabled(): Promise<boolean> {
  try {
    const row = await db
      .select({ value: runtimeSetting.value })
      .from(runtimeSetting)
      .where(eq(runtimeSetting.key, EMAIL_OTP_SETTING_KEY))
      .get();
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
  enabled: boolean,
  actorEmail: string,
  meta: RequestMeta,
  note?: AuditNote,
): Promise<boolean> {
  const before = await isEmailOtpEnabled();
  if (before === enabled) {
    return false;
  }
  const row = {
    value: enabled ? "on" : "off",
    updatedAt: Date.now(),
    updatedBy: actorEmail,
  };
  await db
    .insert(runtimeSetting)
    .values({ key: EMAIL_OTP_SETTING_KEY, ...row })
    .onConflictDoUpdate({ target: runtimeSetting.key, set: row });
  // The sign-in page's copy (public.config, src/lib/public-cache.ts).
  await forgetSetting(EMAIL_OTP_CACHE_KEY);
  await recordAudit(note, {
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
