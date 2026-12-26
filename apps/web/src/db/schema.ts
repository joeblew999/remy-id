import { integer, sqliteTable, text } from "void/schema-d1";

/** Per-user notes stored in Void D1 and keyed by Remy ID's stable `sub` (never email). */
export const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  userSub: text("user_sub").notNull(),
  text: text("text").notNull(),
  createdAt: integer("created_at").notNull(),
});
