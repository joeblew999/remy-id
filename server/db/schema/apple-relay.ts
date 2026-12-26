import { index, integer, sqliteTable, text } from "void/schema-d1";

/**
 * Apple private relay addresses whose forwarding the person turned off (Apple's `email-disabled`
 * server-to-server notification; `email-enabled` deletes the row). While a row exists, sign-in codes
 * to that address can't arrive, so email codes don't count as a way into the Remy ID
 * (plans/mobile-sign-in.md, "One person, several sign-in methods"; src/lib/account-methods.ts).
 * Keyed by the Apple user id the notice names; the row follows that Apple link (deleted with it,
 * moved by a merge, deleted with the identity).
 */
export const appleRelayOff = sqliteTable(
  "apple_relay_off",
  {
    /** Apple's user id (account.accountId of the Apple link). */
    appleSub: text("appleSub").primaryKey(),
    userId: text("userId").notNull(),
    /** The relay address Apple named, lower-cased. */
    email: text("email").notNull(),
    /** When Apple said forwarding was turned off (ms). */
    since: integer("since").notNull(),
  },
  (t) => [index("apple_relay_off_user_idx").on(t.userId)],
);

/**
 * Apple server-to-server notices already handled, by their `jti` (src/lib/apple.ts replay store).
 * Ids older than the notices' max age (plus a day) are pruned as new ones arrive.
 */
export const appleNotice = sqliteTable("apple_notice", {
  jti: text("jti").primaryKey(),
  issuedAt: integer("issuedAt").notNull(),
  receivedAt: integer("receivedAt").notNull(),
});
