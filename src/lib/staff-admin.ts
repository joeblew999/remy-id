// Staff managed in /admin/users (plans/product.md stage 8): users.staff.list, users.staff.add and
// users.staff.remove, the same from the page, `bun run admin staff …` and MCP (the list only: adding
// and removing staff is never a token's decision, src/lib/scopes.ts).
//
//   ADMIN_EMAILS   the bootstrap list: always staff, shown here, never changed here (only with
//                  `bun run setup secrets -- --admin <emails>`)
//   staff_member   addresses staff add (a person may be added before their first sign-in) and remove
//
// The check itself is src/lib/staff.ts isStaff. Cloudflare Access, when it is in front of Admin,
// lets in only the emails its staff policy was given, and only a terminal can change that policy
// (the Worker holds no Cloudflare token), so every answer carries the command that gives Access the
// new list (staffAccessNote) while Access is on; `bun run doctor` reports the difference until then.
import { userTable } from "@auth-schema";
import { staffMember } from "@schema";
import { count, eq, sql } from "void/db";
import type { SQL } from "void/db";
import type { StaffChangeResult, StaffList } from "../contract/admin";
import { AdminError, readAdminEmails } from "./admin";
import type { RemyIdEnv } from "./admin";
import { accessSwitch } from "./admin-access";
import type { AccessEnv } from "./admin-access";
import {
  AUDIT_ACTIONS,
  STAFF_ACCESS_COMMAND,
  STAFF_ADDED_MAX,
  staffAccessNote,
  staffBootstrapRefusal,
} from "./admin-catalog";
import { recordAudit } from "./audit";
import type { AuditNote } from "./audit";
import { isUserDisabled } from "./identity-lifecycle";
import { keyset, pageLimit } from "./keyset";
import { primaryDb } from "./primary-db";
import { siteCommand } from "./setup-spec";
import type { RemyIdSite } from "./setup-spec";
import { isTestAddress } from "./sign-in-hints";
import { forgetStaff, staffKey } from "./staff";

export const STAFF_TEST_ADDRESS_MESSAGE =
  "A .test address can't be staff: anyone can sign in to one with the published test code.";
export const STAFF_SELF_REMOVE_MESSAGE =
  "You can't remove yourself from staff. Ask another member of staff to remove you.";
export const STAFF_FULL_MESSAGE = `Staff already has ${STAFF_ADDED_MAX} people added here, the most it can hold. Remove someone first.`;

/** Where a change has to reach besides Remy ID: Access's staff policy, while Access is on. */
export interface StaffDeps {
  env: RemyIdEnv & AccessEnv;
  site: RemyIdSite;
}

/** The note that names the command for Access, or null while Access is off. */
export function accessNoteFor(deps: StaffDeps): string | null {
  return accessSwitch(deps.env).kind === "off"
    ? null
    : staffAccessNote(siteCommand(deps.site, STAFF_ACCESS_COMMAND));
}

/** `expression IN` a list, bound as one JSON parameter (D1 allows 100 bound parameters). */
function inJsonList(expression: SQL | typeof userTable.email, values: ReadonlyArray<string>): SQL {
  return sql`${expression} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

/** In address order (the primary key). */
const STAFF_ORDER = keyset<{ email: string }>("staff", [
  { key: staffMember.email, order: "asc", kind: "string", of: (row) => row.email },
]);

/** users.staff.list: the bootstrap list, then a page of the staff added here, in address order. */
export async function listStaff(
  deps: StaffDeps,
  opts: { cursor?: string | null; limit?: number | null } = {},
): Promise<StaffList> {
  const limit = pageLimit(opts.limit);
  const bootstrap = await readAdminEmails(deps.env);
  const primary = primaryDb();
  const [rows, [added], accounts] = await primary.batch([
    primary
      .select({
        email: staffMember.email,
        addedBy: staffMember.addedBy,
        addedAt: staffMember.addedAt,
        userId: userTable.id,
      })
      .from(staffMember)
      .leftJoin(userTable, eq(userTable.email, staffMember.email))
      .where(STAFF_ORDER.after(opts.cursor))
      .orderBy(...STAFF_ORDER.orderBy)
      .limit(limit + 1),
    primary.select({ n: count() }).from(staffMember),
    // The bootstrap list's accounts (user_email_unique answers each address).
    primary
      .select({ email: userTable.email })
      .from(userTable)
      .where(inJsonList(userTable.email, bootstrap)),
  ]);
  const page = STAFF_ORDER.page(rows, limit);
  const withAccount = new Set(accounts.map((a) => a.email.toLowerCase()));
  return {
    items: page.items.map((row) => ({
      email: row.email,
      addedBy: row.addedBy,
      addedAt: row.addedAt,
      hasAccount: row.userId !== null,
    })),
    nextCursor: page.nextCursor,
    bootstrap: bootstrap.map((email) => ({ email, hasAccount: withAccount.has(email) })),
    added: added?.n ?? 0,
    accessNote: accessNoteFor(deps),
  };
}

/**
 * users.staff.add: makes `email` staff. An ADMIN_EMAILS address, or one already added, is already
 * staff. Refused: a `.test` address (test sign-in uses a published code), a disabled identity
 * (enable it first), and more than STAFF_ADDED_MAX added.
 */
export async function addStaff(
  deps: StaffDeps,
  input: { email: string; actorEmail: string; note?: AuditNote },
): Promise<StaffChangeResult> {
  const email = staffKey(input.email);
  const accessNote = accessNoteFor(deps);
  if ((await readAdminEmails(deps.env)).includes(email)) {
    await recordAudit(input.note, {
      action: AUDIT_ACTIONS.staffAdded,
      actorEmail: input.actorEmail,
      target: email,
      detail: `${email} is already staff (ADMIN_EMAILS)`,
    });
    return { email, outcome: "already", accessNote };
  }
  if (isTestAddress(email)) {
    throw new AdminError(400, STAFF_TEST_ADDRESS_MESSAGE);
  }
  const primary = primaryDb();
  const [existing, user, [added]] = await primary.batch([
    primary
      .select({ email: staffMember.email })
      .from(staffMember)
      .where(eq(staffMember.email, email))
      .limit(1),
    primary.select({ id: userTable.id }).from(userTable).where(eq(userTable.email, email)).limit(1),
    primary.select({ n: count() }).from(staffMember),
  ]);
  if (existing.length > 0) {
    await recordAudit(input.note, {
      action: AUDIT_ACTIONS.staffAdded,
      actorEmail: input.actorEmail,
      target: email,
      detail: `${email} is already staff`,
    });
    return { email, outcome: "already", accessNote };
  }
  const userId = user[0]?.id;
  if (userId && (await isUserDisabled(userId))) {
    throw new AdminError(
      400,
      `${email} is disabled. Enable the account first, then add it to staff.`,
    );
  }
  if ((added?.n ?? 0) >= STAFF_ADDED_MAX) {
    throw new AdminError(400, STAFF_FULL_MESSAGE);
  }
  await primary
    .insert(staffMember)
    .values({ email, addedBy: input.actorEmail, addedAt: Date.now() })
    .onConflictDoNothing();
  forgetStaff(email);
  await recordAudit(input.note, {
    action: AUDIT_ACTIONS.staffAdded,
    actorEmail: input.actorEmail,
    target: email,
    detail: `Added ${email} to staff${userId ? "" : " (no Remy ID yet: staff from their first sign-in)"}`,
  });
  return { email, outcome: "added", accessNote };
}

/**
 * users.staff.remove: takes an added address off staff, at once (the next request checks again).
 * Never an ADMIN_EMAILS address, never the caller's own. An address that isn't staff: nothing to do.
 */
export async function removeStaff(
  deps: StaffDeps,
  input: { email: string; actorEmail: string; note?: AuditNote },
): Promise<StaffChangeResult> {
  const email = staffKey(input.email);
  if ((await readAdminEmails(deps.env)).includes(email)) {
    throw new AdminError(400, staffBootstrapRefusal(email));
  }
  if (email === staffKey(input.actorEmail)) {
    throw new AdminError(400, STAFF_SELF_REMOVE_MESSAGE);
  }
  const removed = await primaryDb()
    .delete(staffMember)
    .where(eq(staffMember.email, email))
    .returning({ email: staffMember.email });
  forgetStaff(email);
  const outcome = removed.length > 0 ? "removed" : "absent";
  await recordAudit(input.note, {
    action: AUDIT_ACTIONS.staffRemoved,
    actorEmail: input.actorEmail,
    target: email,
    detail:
      outcome === "removed"
        ? `Removed ${email} from staff`
        : `${email} was not staff added here: nothing to remove`,
  });
  return { email, outcome, accessNote: accessNoteFor(deps) };
}
