import { index, integer, sqliteTable, text, uniqueIndex } from "void/schema-d1";

/**
 * Registration credentials (plans/product.md stage 7): a token staff issue for one client id, so an
 * app's setup script can register or update that one client on POST /api/clients without holding
 * BETTER_AUTH_SECRET. Only the token's SHA-256 is kept; the token itself is shown once, when it is
 * issued. Written only by src/lib/registration-credentials.ts (clients.credentials.*), and revoked
 * with the client it is for when that client is deleted (src/lib/clients.ts deleteClient).
 */
export const registrationCredential = sqliteTable(
  "registration_credential",
  {
    /** Shown to staff and named in audit rows (`registration/<id>`); never a secret. */
    id: text("id").primaryKey(),
    /** The one client it may register or update (which need not exist yet). */
    clientId: text("clientId").notNull(),
    /** base64url SHA-256 of the token: the lookup key. */
    tokenHash: text("tokenHash").notNull(),
    /** What staff wrote it for (who holds it, which setup script), shown in the list. */
    label: text("label"),
    createdAt: integer("createdAt").notNull(),
    createdBy: text("createdBy"),
    lastUsedAt: integer("lastUsedAt"),
    /** Set once: a revoked credential never works again. */
    revokedAt: integer("revokedAt"),
    revokedBy: text("revokedBy"),
  },
  (t) => [
    uniqueIndex("registration_credential_tokenHash_idx").on(t.tokenHash),
    // The list: newest first, all of them or one client's.
    index("registration_credential_createdAt_id_idx").on(t.createdAt, t.id),
    index("registration_credential_clientId_createdAt_id_idx").on(t.clientId, t.createdAt, t.id),
  ],
);
