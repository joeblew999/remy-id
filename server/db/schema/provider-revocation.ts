import { index, integer, sqliteTable, text } from "void/schema-d1";

/**
 * Sign-in provider revokes that failed when an identity was deleted (plans/mobile-sign-in.md,
 * "Account deletion and Apple revoke"), kept so the 5-minute cron (src/crons/security-events.ts)
 * can try again with the notices' backoff for 24 hours. The token is the person's Apple refresh
 * (or access) token, encrypted with BETTER_AUTH_SECRET: the purge has deleted the `account` and
 * `apple_grant` rows it came from. A row is deleted when the provider accepts the revoke or when
 * Remy ID gives up; both are audited (src/lib/provider-revocations.ts).
 */
export const providerRevocation = sqliteTable(
  "provider_revocation",
  {
    id: text("id").primaryKey(),
    /** Better Auth provider id: "apple". */
    provider: text("provider").notNull(),
    /** The client the token was issued to (Apple: Services ID or an app's bundle id). */
    clientId: text("clientId").notNull(),
    /** Encrypted with BETTER_AUTH_SECRET. Never returned by any procedure. */
    token: text("token").notNull(),
    /** refresh_token | access_token */
    tokenTypeHint: text("tokenTypeHint").notNull(),
    /** The deleted identity's id and email, for staff reading `audit notices`. */
    userId: text("userId").notNull(),
    email: text("email"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("lastError"),
    createdAt: integer("createdAt").notNull(),
    lastAttemptAt: integer("lastAttemptAt"),
    nextAttemptAt: integer("nextAttemptAt").notNull(),
  },
  (t) => [index("provider_revocation_due_idx").on(t.nextAttemptAt)],
);
