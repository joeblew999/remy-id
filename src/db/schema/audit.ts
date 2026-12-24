import { index, integer, sqliteTable, text } from "void/schema-d1";

/** How an audit row ended: pending (written before the change, never closed), success or failed. */
export const AUDIT_STATUSES = ["pending", "success", "failed"] as const;

/**
 * Append-only audit log for auth events and admin changes. A write or destructive oRPC procedure
 * writes its row at the door (src/app/rpc.ts): `pending` before the change, then `success` or
 * `failed` with the oRPC error `code`; `procedure` is its path. Rows written outside a procedure
 * (Better Auth hooks, crons) have no procedure and are written already closed.
 */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    action: text("action").notNull(),
    actorEmail: text("actorEmail"),
    target: text("target"),
    detail: text("detail"),
    ip: text("ip"),
    country: text("country"),
    userAgent: text("userAgent"),
    createdAt: integer("createdAt").notNull(),
    status: text("status", { enum: AUDIT_STATUSES }).notNull().default("success"),
    /** The oRPC error code of a failed procedure (BAD_REQUEST, NOT_FOUND, …); null otherwise. */
    code: text("code"),
    /** The oRPC procedure path ("clients.update") of a row written at the door. */
    procedure: text("procedure"),
  },
  (t) => [
    // (createdAt, id): newest-first order, keyset paging, the 24-hour summary and the 30-day purge.
    index("audit_log_createdAt_id_idx").on(t.createdAt, t.id),
    // The admin search (src/lib/audit.ts auditSearch): an exact actor or target, an action prefix.
    index("audit_log_actorEmail_idx").on(t.actorEmail),
    // One person's own rows, newest first (src/lib/account-data.ts): their sign-in history, paged
    // by (createdAt, id), and the activity in their data export. It also answers the exact-actor
    // search above, so audit_log_actorEmail_idx can go in a later deploy (expand/contract).
    index("audit_log_actorEmail_createdAt_id_idx").on(t.actorEmail, t.createdAt, t.id),
    index("audit_log_target_idx").on(t.target),
    index("audit_log_action_idx").on(t.action),
    // The outcome filter (src/lib/audit.ts isFailure / isSuccess), newest first.
    index("audit_log_status_createdAt_idx").on(t.status, t.createdAt),
  ],
);
