import { index, integer, primaryKey, sqliteTable, text } from "void/schema-d1";

// Identity lifecycle (plans/identity-lifecycle.md): disabling an identity everywhere, and the
// notices (Security Event Tokens) Remy ID sends to every app that knew the person when it is
// disabled, enabled again or deleted. src/lib/identity-lifecycle.ts and src/lib/security-events.ts
// also create these tables at runtime (CREATE TABLE IF NOT EXISTS, like client_policy), so the
// migration for them must keep IF NOT EXISTS.

/**
 * Identities disabled at Remy ID level (users.disable): a row means no sign-in by any method, no
 * code and no tokens for any app, until users.enable deletes it. Separate from each app's own
 * suspensions. Better Auth's `banned` is enforced only by its admin plugin, which remy-id does not
 * use, so the session-create hook in src/auth.ts checks this table instead.
 */
export const disabledUser = sqliteTable("disabled_user", {
  userId: text("userId").primaryKey(),
  disabledAt: integer("disabledAt").notNull(),
  /** The admin who disabled it (email), for the users page. */
  disabledBy: text("disabledBy"),
  /** Optional note for admins; never sent to apps or shown to the person. */
  reason: text("reason"),
});

/** Where an app wants identity notices (its events URL), set through clients.register/update. */
export const clientEventReceiver = sqliteTable("client_event_receiver", {
  clientId: text("clientId").primaryKey(),
  eventsUri: text("eventsUri").notNull(),
  updatedAt: integer("updatedAt").notNull(),
});

/**
 * Apps a person has used: recorded each time /oauth2/token redeems a code or refresh token for
 * them. Consents and tokens can be revoked or expire, but an app that once learned who someone is
 * still holds their data, so it must still be told when they are deleted.
 */
export const userClientLink = sqliteTable(
  "user_client_link",
  {
    userId: text("userId").notNull(),
    clientId: text("clientId").notNull(),
    firstSeenAt: integer("firstSeenAt").notNull(),
    /** Set when the row is first recorded and not refreshed after (src/lib/security-events.ts
     * recordClientUse); only a merge reads it, keeping the later of two. */
    lastSeenAt: integer("lastSeenAt").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.clientId] }),
    index("user_client_link_clientId_idx").on(t.clientId),
  ],
);

/**
 * One Security Event Token (RFC 8417) for one app, and how delivering it went. `id` is the SET's
 * `jti`; `token` is the signed SET, sent unchanged on every attempt so receivers can dedupe by jti.
 */
export const securityEventDelivery = sqliteTable(
  "security_event_delivery",
  {
    id: text("id").primaryKey(),
    clientId: text("clientId").notNull(),
    /** account-disabled | account-enabled | account-purged */
    event: text("event").notNull(),
    /** The SET's subject: the person's Remy ID user id (`sub`). */
    subject: text("subject").notNull(),
    /** For admins reading failed deliveries; the SET itself carries only `sub`. */
    email: text("email"),
    token: text("token").notNull(),
    /** pending | delivered | failed | superseded */
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastStatus: integer("lastStatus"),
    lastError: text("lastError"),
    createdAt: integer("createdAt").notNull(),
    lastAttemptAt: integer("lastAttemptAt"),
    nextAttemptAt: integer("nextAttemptAt").notNull(),
    deliveredAt: integer("deliveredAt"),
  },
  (t) => [
    index("security_event_delivery_due_idx").on(t.status, t.nextAttemptAt),
    index("security_event_delivery_subject_idx").on(t.clientId, t.subject),
    // audit.notices pages newest first (createdAt, then rowid, which every index carries), with
    // or without its status filter (src/lib/security-events.ts listDeliveries).
    index("security_event_delivery_createdAt_idx").on(t.createdAt),
    index("security_event_delivery_status_createdAt_idx").on(t.status, t.createdAt),
  ],
);
