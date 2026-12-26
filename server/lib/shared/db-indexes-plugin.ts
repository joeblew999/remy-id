import type { BetterAuthPlugin } from "better-auth";

/**
 * Indexes Better Auth's own tables need at a million users. Better Auth merges a plugin's table
 * `indexes` into its schema, and Void generates the Drizzle schema and migration from it
 * (`bun run db:generate`), so these are declared here, never written as SQL.
 *
 * - account (providerId, accountId): every Google or Apple sign-in looks its account up by both
 *   (Better Auth's findOAuthUser / findAccountByProviderId); only userId was indexed.
 * - user (createdAt): the admin user list's order and keyset paging (ties on a millisecond are rare).
 * - session, verification, oauthAccessToken, oauthRefreshToken (expiresAt): live-session counts and
 *   the cleanup job that deletes expired rows.
 */
export function databaseIndexes() {
  return {
    id: "remy-id-indexes",
    schema: {
      account: { fields: {}, indexes: [{ fields: ["providerId", "accountId"] }] },
      user: { fields: {}, indexes: [{ fields: ["createdAt"] }] },
      session: { fields: {}, indexes: [{ fields: ["expiresAt"] }] },
      verification: { fields: {}, indexes: [{ fields: ["expiresAt"] }] },
      oauthAccessToken: { fields: {}, indexes: [{ fields: ["expiresAt"] }] },
      oauthRefreshToken: { fields: {}, indexes: [{ fields: ["expiresAt"] }] },
    },
  } satisfies BetterAuthPlugin;
}
