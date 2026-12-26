// The person's own data, for /account (oRPC `account.signIns.list` and `account.export`), on Void's
// `db` (plans/typed-data.md).
//
// Their audit rows are the ones whose actor is their current address (audit rows hold addresses as
// text, never a user id; rows under an earlier address stay under it). Each read walks
// audit_log_actorEmail_createdAt_id_idx newest first, from that address only, so it costs the same
// with ten rows in the log or ten million:
//   - sign-in history: keyset pages (src/lib/keyset.ts) of the sign-in actions, the action list
//     applied as the walk goes (its own index switched off, walkOrder()).
//   - the export: the newest EXPORT_LIMITS.activity rows, without `detail` (staff's words, which can
//     name other people) and with a target only when it names a sign-in method.
// The address and the person's other rows are read on the D1 primary: an address just changed, a
// device just signed in, a method just connected must show.
import { userTable } from "@auth-schema";
import { auditLog } from "@schema";
import { and, db, desc, eq, inArray } from "void/db";
import { linksForExport } from "./account-methods";
import {
  EXPORT_FORMAT,
  EXPORT_LIMITS,
  SIGN_IN_ACTION_OUTCOMES,
  signInMethodOf,
} from "./account-data-types";
import type { SignInMethodName, SignInOutcome } from "./account-data-types";
import { AdminError } from "../admin/admin";
import { AUDIT_RETENTION_DAYS } from "../admin/admin-catalog";
import type { AuditStatus } from "../admin/audit";
import { deviceLabel } from "../auth/device";
import { listGrants } from "../auth/grants";
import { passkeysForExport } from "../auth/passkeys";
import type { GrantItem } from "../auth/grants";
import { keyset, pageLimit, walkOrder } from "../shared/keyset";
import type { Page } from "../shared/paging";
import { listOwnSessions } from "../auth/sessions";
import type { OwnSession } from "../auth/sessions";

/** The caller's current address, as audit rows store it (lower-case), read on the primary. */
async function ownProfile(userId: string) {
  const user = await db
    .select({
      id: userTable.id,
      email: userTable.email,
      name: userTable.name,
      emailVerified: userTable.emailVerified,
      image: userTable.image,
      locale: userTable.locale,
      createdAt: userTable.createdAt,
      updatedAt: userTable.updatedAt,
    })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .get();
  if (!user) {
    throw new AdminError(404, "Account not found");
  }
  return user;
}

// ---------------------------------------------------------------------------------------------
// Sign-in history (account.signIns.list)
// ---------------------------------------------------------------------------------------------

export interface SignInEvent {
  id: string;
  createdAt: number;
  outcome: SignInOutcome;
  method: SignInMethodName | null;
  ip: string | null;
  country: string | null;
  userAgent: string | null;
  /** "Chrome on macOS" (src/lib/device.ts). */
  device: string;
}

/** Newest first; rows of the same millisecond by id (audit_log_actorEmail_createdAt_id_idx). */
const SIGN_INS = keyset<{ createdAt: number; id: string }>("sign-ins", [
  { key: auditLog.createdAt, order: "desc", kind: "number", of: (row) => row.createdAt },
  { key: auditLog.id, order: "desc", kind: "string", of: (row) => row.id },
]);

const SIGN_IN_ACTIONS = Object.keys(SIGN_IN_ACTION_OUTCOMES);

/**
 * One page of `email`'s sign-in rows (limit + 1, for the next cursor): the address picks the index
 * range, the actions filter as the walk goes. Exported for the query-plan test.
 */
export function signInPageQuery(email: string, cursor: string | null | undefined, limit: number) {
  return db
    .select({
      id: auditLog.id,
      action: auditLog.action,
      target: auditLog.target,
      ip: auditLog.ip,
      country: auditLog.country,
      userAgent: auditLog.userAgent,
      createdAt: auditLog.createdAt,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.actorEmail, email),
        inArray(walkOrder(auditLog.action, true), SIGN_IN_ACTIONS),
        SIGN_INS.after(cursor),
      ),
    )
    .orderBy(...SIGN_INS.orderBy)
    .limit(limit + 1);
}

/** account.signIns.list: the caller's sign-ins, newest first. A bad cursor is AdminError 400. */
export async function listOwnSignIns(
  userId: string,
  input: { cursor?: string | null; limit?: number | null },
): Promise<Page<SignInEvent> & { keptDays: number }> {
  const limit = pageLimit(input.limit);
  const { email } = await ownProfile(userId);
  const rows = await signInPageQuery(email.toLowerCase(), input.cursor, limit);
  const page = SIGN_INS.page(rows, limit);
  return {
    items: page.items.map((row) => ({
      id: row.id,
      createdAt: row.createdAt,
      outcome: SIGN_IN_ACTION_OUTCOMES[row.action] ?? "failure",
      method: signInMethodOf(row.target),
      ip: row.ip,
      country: row.country,
      userAgent: row.userAgent,
      device: deviceLabel(row.userAgent),
    })),
    nextCursor: page.nextCursor,
    keptDays: AUDIT_RETENTION_DAYS,
  };
}

// ---------------------------------------------------------------------------------------------
// The export (account.export)
// ---------------------------------------------------------------------------------------------

export interface ExportActivity {
  id: string;
  action: string;
  status: AuditStatus;
  createdAt: number;
  ip: string | null;
  country: string | null;
  userAgent: string | null;
  procedure: string | null;
  method: SignInMethodName | null;
}

interface Capped<Item> {
  items: Array<Item>;
  limit: number;
  truncated: boolean;
}

function capped<Item>(rows: Array<Item>, limit: number): Capped<Item> {
  return { items: rows.slice(0, limit), limit, truncated: rows.length > limit };
}

export interface AccountExport {
  format: typeof EXPORT_FORMAT;
  exportedAt: number;
  profile: Awaited<ReturnType<typeof ownProfileForExport>>;
  signInMethods: Awaited<ReturnType<typeof linksForExport>>;
  passkeys: Awaited<ReturnType<typeof passkeysForExport>>;
  connectedApps: Array<GrantItem>;
  sessions: Capped<OwnSession>;
  activity: Capped<ExportActivity> & { keptDays: number };
}

async function ownProfileForExport(userId: string) {
  const user = await ownProfile(userId);
  return { ...user, createdAt: user.createdAt.getTime(), updatedAt: user.updatedAt.getTime() };
}

/** The newest EXPORT_LIMITS.activity + 1 of `email`'s own audit rows. Exported for the plan test. */
export function activityQuery(email: string) {
  return db
    .select({
      id: auditLog.id,
      action: auditLog.action,
      status: auditLog.status,
      target: auditLog.target,
      createdAt: auditLog.createdAt,
      ip: auditLog.ip,
      country: auditLog.country,
      userAgent: auditLog.userAgent,
      procedure: auditLog.procedure,
    })
    .from(auditLog)
    .where(eq(auditLog.actorEmail, email))
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(EXPORT_LIMITS.activity + 1);
}

/** account.export: everything Remy ID keeps about the caller, each growing list capped. */
export async function exportOwnData(
  caller: { userId: string; sessionId: string },
  now: number = Date.now(),
): Promise<AccountExport> {
  const profile = await ownProfileForExport(caller.userId);
  const [signInMethods, passkeys, connectedApps, sessions, activity] = await Promise.all([
    linksForExport(caller.userId),
    passkeysForExport(caller.userId),
    listGrants(caller.userId),
    listOwnSessions(caller.userId, caller.sessionId, now, EXPORT_LIMITS.sessions + 1),
    activityQuery(profile.email.toLowerCase()),
  ]);
  return {
    format: EXPORT_FORMAT,
    exportedAt: now,
    profile,
    signInMethods,
    passkeys,
    connectedApps,
    sessions: capped(sessions, EXPORT_LIMITS.sessions),
    activity: {
      ...capped(
        activity.map(({ target, ...row }) => ({ ...row, method: signInMethodOf(target) })),
        EXPORT_LIMITS.activity,
      ),
      keptDays: AUDIT_RETENTION_DAYS,
    },
  };
}
