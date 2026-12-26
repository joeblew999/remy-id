import { integer, sqliteTable, text } from "void/schema-d1";

/** Per-user notes stored in Void D1 and keyed by Remy ID's stable `sub` (never email). */
export const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  userSub: text("user_sub").notNull(),
  text: text("text").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** Registered mobile push notification devices (APNs / FCM) keyed by Remy ID `sub`. */
export const devices = sqliteTable("devices", {
  id: text("id").primaryKey(),
  userSub: text("user_sub").notNull(),
  platform: text("platform").notNull(),
  token: text("token").notNull(),
  model: text("model").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * Users whose access was revoked via Remy ID Security Event Tokens (`POST /auth/events`:
 * `account-disabled`, `account-purged`, `identity-merged`), cleared on `account-enabled`.
 */
export const revokedUsers = sqliteTable("revoked_users", {
  userSub: text("user_sub").primaryKey(),
  reason: text("reason").notNull(),
  revokedAt: integer("revoked_at").notNull(),
});
