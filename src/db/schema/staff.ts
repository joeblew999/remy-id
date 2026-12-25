import { integer, sqliteTable, text } from "void/schema-d1";

/**
 * Staff added in /admin/users (plans/product.md stage 8): people who manage Remy ID besides the
 * bootstrap list, the ADMIN_EMAILS Worker secret, which is always staff and never changes here.
 * Written only by src/lib/staff.ts (users.staff.add / users.staff.remove, audited); read by the one
 * staff check there (isStaff), from the D1 primary. Removing someone deletes the row: the audit log
 * keeps who added and removed them.
 */
export const staffMember = sqliteTable("staff_member", {
  /** Lower-cased, as Better Auth stores addresses: the primary key answers the check. */
  email: text("email").primaryKey(),
  /** Who added them (the audit actor: a staff email). */
  addedBy: text("addedBy").notNull(),
  /** Milliseconds since the epoch. */
  addedAt: integer("addedAt").notNull(),
});
