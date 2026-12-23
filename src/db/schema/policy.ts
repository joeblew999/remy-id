import { integer, sqliteTable, text } from "void/schema-d1";

/** Lightweight per-client access policy (e.g. restricting internal apps to ADMIN_EMAILS). */
export const clientPolicy = sqliteTable("client_policy", {
  clientId: text("clientId").primaryKey(),
  staffOnly: integer("staffOnly").notNull().default(0),
  updatedAt: integer("updatedAt").notNull(),
});
