import { index, integer, sqliteTable, text } from "void/schema-d1";

/** Append-only audit log for auth events and OAuth client administration. */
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
  },
  (t) => [index("audit_log_createdAt_idx").on(t.createdAt)],
);
