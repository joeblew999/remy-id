import { integer, sqliteTable, text } from "void/schema-d1";

/** Runtime switches flipped through oRPC setup.remove/restore (e.g. email sign-in codes on/off). */
export const runtimeSetting = sqliteTable("runtime_setting", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updatedAt").notNull(),
  updatedBy: text("updatedBy"),
});
