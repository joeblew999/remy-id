import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "void/schema-d1";

// The "add app" registry and the token-exchange grant (plans/mobile-sign-in.md). Written only by
// the apps.* procedures (src/lib/app-registry.ts) and the grant (src/lib/token-exchange.ts).

/**
 * One Remy app (Remy Sport, …): its Remy ID clients. The key (`id`) and the client ids are Remy-side
 * names, independent of the bundle id and package, so changing those stays cheap.
 */
export const app = sqliteTable("app", {
  /** Lowercase key, e.g. "remy-sport"; also the default client id stem. */
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Its confidential web client, if it has one. */
  webClientId: text("webClientId"),
  /** Its public PKCE client for the phone and desktop apps, if it has one. */
  nativeClientId: text("nativeClientId"),
  /** Desktop app: null none · 0 deep link only · 1 also http://127.0.0.1 (loopback). */
  desktopLoopback: integer("desktopLoopback"),
  createdAt: integer("createdAt").notNull(),
  updatedAt: integer("updatedAt").notNull(),
});

/**
 * One platform of an app: the iPhone/iPad bundle id or the Android package. A bundle id or package
 * belongs to one app only (checked in code across platforms; unique per platform here).
 */
export const appPlatform = sqliteTable(
  "app_platform",
  {
    appId: text("appId").notNull(),
    /** ios | android */
    platform: text("platform").notNull(),
    /** The bundle id (ios) or package name (android). */
    identifier: text("identifier").notNull(),
    /** ios: native Sign in with Apple is on (its bundle id is an Apple audience). */
    apple: integer("apple").notNull().default(0),
    /** JSON array: Google OAuth client ids of this platform (native Google, off for now). */
    googleClientIds: text("googleClientIds").notNull().default("[]"),
    /** JSON array: android signing-certificate SHA-1s (debug, upload, Play App Signing). */
    certSha1s: text("certSha1s").notNull().default("[]"),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.platform] }),
    uniqueIndex("app_platform_identifier_idx").on(t.platform, t.identifier),
  ],
);

/**
 * Provider tokens the token-exchange grant already redeemed: key = SHA-256(iss|sub|nonce), so a
 * token (or an Apple code's token) works once. Rows past `expiresAt` are pruned as new ones arrive.
 */
export const tokenExchangeRedemption = sqliteTable(
  "token_exchange_redemption",
  {
    key: text("key").primaryKey(),
    clientId: text("clientId").notNull(),
    expiresAt: integer("expiresAt").notNull(),
  },
  (t) => [
    index("token_exchange_redemption_expires_idx").on(t.expiresAt),
    index("token_exchange_redemption_client_idx").on(t.clientId),
  ],
);

/**
 * Apple refresh tokens per Apple client id a person used (the Services ID for the web, each app's
 * bundle id for native sign-in), encrypted with BETTER_AUTH_SECRET. Better Auth's account row keeps
 * only the latest sign-in's tokens; deleting the identity revokes every row here at Apple
 * (src/lib/apple.ts revokeAppleForUser).
 */
export const appleGrant = sqliteTable(
  "apple_grant",
  {
    userId: text("userId").notNull(),
    appleClientId: text("appleClientId").notNull(),
    refreshToken: text("refreshToken").notNull(),
    updatedAt: integer("updatedAt").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.appleClientId] }),
    index("apple_grant_client_idx").on(t.appleClientId),
  ],
);
