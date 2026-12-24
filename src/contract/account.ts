// oRPC contract for /account: who is calling (`me`), and the signed-in person's own app launcher,
// connected apps and sessions. Self-service, not admin: apart from `me` (anyone may ask who they
// are) every procedure needs `account:read` or `account:write` (src/lib/scopes.ts), which only a
// browser session holds, for its own account and nobody else's; other callers are refused
// (UNAUTHORIZED) and these are never MCP tools (account scopes never ride on a token).
// tests/account-rpc.test.ts holds these rules. Implemented in src/app/routers/account.ts.
// Sign-out stays on Better Auth's own endpoint (/api/auth).
import {
  accountTable,
  oauthClientTable,
  oauthConsentTable,
  sessionTable,
  userTable,
} from "@auth-schema";
import { oc } from "@orpc/contract";
import { createSelectSchema } from "void/drizzle-zod";
import { z } from "zod";
import {
  ADDRESS_BLOCKERS,
  CONNECTABLE_PROVIDERS,
  DISCONNECT_BLOCKERS,
  EMAIL_CODE_REASONS,
  DISPLAY_NAME_MAX,
} from "../lib/sign-in-method-types";
import { locales } from "../lib/locale";
import { anonymous, audits, requires } from "./access";
import { AccountDeleteInputSchema, ProviderRevokeSchema, UserDeleteResultSchema } from "./identity";

/** Contract paths under this key are self-service (tests/admin-alignment.test.ts skips them). */
export const ACCOUNT_CONTRACT_KEY = "account";

/** The caller's `user` row (from the table, plans/typed-data.md), in the order GET /api/me answered. */
export const MeUserSchema = createSelectSchema(userTable, {
  /** As the session carries it, which may be without one. */
  name: z.string().nullable(),
}).pick({ id: true, email: true, name: true, emailVerified: true });

/** Who is calling, as the legacy GET /api/me answered (removed 2026-12-24). */
export const MeResponseSchema = z.object({
  /** A browser session (the signed CLI and MCP tokens are not "signed in": no session). */
  signedIn: z.boolean(),
  /** The session's email is in ADMIN_EMAILS (labelled "Staff"). */
  isAdmin: z.boolean(),
  user: MeUserSchema.nullable(),
});

/** `account.me`: the same, plus every scope the caller holds (pages hide what they can't do). */
export const AccountMeSchema = MeResponseSchema.extend({
  /** Remy ID scopes (src/lib/scopes.ts), e.g. ["account:read", "account:write", "clients:read", …]. */
  scopes: z.array(z.string()),
});

/**
 * An enabled web app on the launcher: its `oauthClient` row's id and name (from the table,
 * plans/typed-data.md; the name falls back to the client id), plus where it opens. In the order
 * GET /api/apps has always answered.
 */
export const LauncherAppSchema = createSelectSchema(oauthClientTable, { name: z.string() })
  .pick({ clientId: true, name: true })
  .extend({
    /** The app's http(s) home, from its redirect URIs (src/lib/apps.ts). */
    launchUrl: z.string(),
  });

/**
 * One of the caller's `oauthConsent` rows (from the table, plans/typed-data.md), scopes decoded and
 * the time in milliseconds, plus the app's name. Picked in the order GET /api/grants has always answered.
 */
export const GrantSchema = createSelectSchema(oauthConsentTable, {
  scopes: z.array(z.string()),
  updatedAt: z.number().nullable(),
})
  .extend({
    /** The app's name (its client id when it has none). */
    name: z.string(),
  })
  .pick({ clientId: true, name: true, scopes: true, updatedAt: true });

/** Where a session started, as Cloudflare named it (src/lib/place.ts). No coordinates, no postcode. */
export const SessionPlaceSchema = z.object({
  city: z.string().optional(),
  region: z.string().optional(),
  /** ISO 3166-1 alpha-2 ("TH"); Cloudflare's "XX" means unknown, "T1" Tor. */
  country: z.string().optional(),
  /** The network's name (Cloudflare's asOrganization), e.g. "AIS Fibre". */
  network: z.string().optional(),
});

/**
 * One of the caller's `session` rows (from the table, plans/typed-data.md; never its token), times in
 * milliseconds since the epoch, plus what is shown about it.
 */
export const AccountSessionSchema = createSelectSchema(sessionTable, {
  createdAt: z.number(),
  /** Last time the session was refreshed: roughly, last active. */
  updatedAt: z.number(),
  expiresAt: z.number(),
})
  .pick({
    id: true,
    userAgent: true,
    ipAddress: true,
    createdAt: true,
    updatedAt: true,
    expiresAt: true,
  })
  .extend({
    /** The session making this request ("This device"). */
    current: z.boolean(),
    /** "Chrome on macOS". */
    device: z.string(),
    place: SessionPlaceSchema.nullable(),
    /** "Bangkok, Thailand · AIS Fibre"; null when the session's place is unknown (e.g. local dev). */
    placeLabel: z.string().nullable(),
  });

/**
 * One sign-in method (a linked Google or Apple account) of the caller's Remy ID: its `account` row's
 * id (from the table, plans/typed-data.md), plus what is shown and allowed. `provider` and `linkedAt`
 * are the row's `providerId` and `createdAt` under the names /account has always used.
 */
export const SignInMethodSchema = createSelectSchema(accountTable)
  .pick({ id: true })
  .extend({
    /** Better Auth provider id: "google", "apple". */
    provider: z.string(),
    /** "Google", "Apple", "Apple · Hide My Email". */
    label: z.string(),
    /** The address the provider gave with this link, if any. */
    address: z.string().optional(),
    addressVerified: z.boolean(),
    /** An Apple Hide My Email address. */
    relayAddress: z.string().optional(),
    linkedAt: z.number(),
    canDisconnect: z.boolean(),
    /** Why not: it is the last way in, or sign-in codes go to the relay this Apple link carries. */
    blockedReason: z.enum(DISCONNECT_BLOCKERS).optional(),
    /** Its address can become the one Remy ID uses (account.email.use). */
    canUseAddress: z.boolean(),
    addressBlockedReason: z.enum(ADDRESS_BLOCKERS).optional(),
  });

export const SignInMethodsSchema = z.object({
  /** The address Remy ID uses: sign-in codes go there and apps get it as `email`. */
  email: z.string(),
  emailIsRelay: z.boolean(),
  /** Whether sign-in codes to that address are a way in right now, and if not, why. */
  emailCodes: z.object({ usable: z.boolean(), reason: z.enum(EMAIL_CODE_REASONS).optional() }),
  methods: z.array(SignInMethodSchema),
  /** Providers this Remy ID offers that aren't connected yet. */
  connectable: z.array(z.enum(CONNECTABLE_PROVIDERS)),
  /** This device signed in within 24 hours (disconnecting needs it). */
  signInFresh: z.boolean(),
  /** Created within 24 hours: /account offers to connect a sign-in used before. */
  newIdentity: z.boolean(),
});

export const accountContract = {
  /** Who is calling: signed in or not, staff or not, and the caller's scopes. Anyone may ask. */
  me: oc.meta(anonymous()).input(z.object({})).output(AccountMeSchema),
  profile: {
    /** Saves the caller's display name (trimmed, 1–100 characters), shared with apps they sign in to. */
    update: oc
      .meta(requires("account:write"), audits({ self: true }))
      .input(z.object({ name: z.string().trim().min(1).max(DISPLAY_NAME_MAX) }))
      .output(z.object({ ok: z.literal(true), name: z.string() })),
  },
  /**
   * Saves the caller's language, one of Remy ID's 27 (plans/languages.md): Remy ID's pages and
   * emails use it, and apps get it as the OIDC `locale` claim with the profile scope.
   */
  setLocale: oc
    .meta(requires("account:write"), audits({ self: true }))
    .input(z.object({ locale: z.enum(locales) }))
    .output(z.object({ ok: z.literal(true), locale: z.enum(locales) })),
  /** Enabled Remy apps to launch; staff-only apps only for staff. */
  apps: oc
    .meta(requires("account:read"))
    .input(z.object({}))
    .output(z.object({ apps: z.array(LauncherAppSchema) })),
  grants: {
    list: oc
      .meta(requires("account:read"))
      .input(z.object({}))
      .output(z.object({ grants: z.array(GrantSchema) })),
    /** Deletes the consent and that app's OAuth tokens for the caller (audited). */
    revoke: oc
      .meta(requires("account:write"), audits({ input: "clientId" }))
      .input(z.object({ clientId: z.string().min(1) }))
      .output(z.object({ ok: z.literal(true), clientId: z.string() })),
  },
  sessions: {
    list: oc
      .meta(requires("account:read"))
      .input(z.object({}))
      .output(z.object({ sessions: z.array(AccountSessionSchema) })),
    /** Signs one of the caller's other devices out (not the current one: sign out for that). */
    revoke: oc
      .meta(requires("account:write"), audits({ input: "sessionId" }))
      .input(z.object({ sessionId: z.string().min(1) }))
      .output(z.object({ ok: z.literal(true), sessionId: z.string() })),
    /** Signs the caller out everywhere except this device. */
    revokeOthers: oc
      .meta(requires("account:write"), audits({ self: true }))
      .input(z.object({}))
      .output(z.object({ ok: z.literal(true), revoked: z.number() })),
  },
  /**
   * The caller's sign-in methods (plans/mobile-sign-in.md, "One person, several sign-in methods"):
   * the linked providers, whether each may be disconnected, and whether email codes are a way in.
   */
  methods: {
    list: oc.meta(requires("account:read")).input(z.object({})).output(SignInMethodsSchema),
    /**
     * Starts connecting another provider: the provider's sign-in URL, which comes back to
     * /account#methods (or `/account?link=<provider>&error=…` when it fails, `link_conflict` when
     * that account is another Remy ID).
     */
    connect: oc
      .meta(requires("account:write"), audits({ input: "provider" }))
      .input(z.object({ provider: z.enum(CONNECTABLE_PROVIDERS) }))
      .output(z.object({ url: z.string() })),
    /**
     * Disconnects one method: the session must have signed in within 24 hours, never the last way
     * in. Apple is asked to revoke the link (retried for 24 hours when Apple fails).
     */
    disconnect: oc
      .meta(requires("account:write"), audits({ input: "methodId" }))
      .input(z.object({ methodId: z.string().min(1) }))
      .output(
        z.object({
          ok: z.literal(true),
          methodId: z.string(),
          provider: z.string(),
          label: z.string(),
          providers: z.array(ProviderRevokeSchema),
        }),
      ),
  },
  email: {
    /**
     * Uses a linked method's verified address as the Remy ID's (sign-in codes, the `email` claim);
     * the caller's apps are told (`identifier-changed`). Never a staff address, never another
     * Remy ID's.
     */
    use: oc
      .meta(requires("account:write"), audits({ input: "methodId" }))
      .input(z.object({ methodId: z.string().min(1) }))
      .output(
        z.object({
          ok: z.literal(true),
          email: z.string(),
          previousEmail: z.string(),
          notified: z.array(z.object({ clientId: z.string(), name: z.string() })),
          noEventsUri: z.array(z.object({ clientId: z.string(), name: z.string() })),
        }),
      ),
  },
  /**
   * Deletes the caller's own Remy ID ("Delete my Remy ID"): `confirm` is their email address, the
   * session must have signed in within 24 hours, never the last staff account. The apps they used
   * are told (plans/identity-lifecycle.md). The session goes with it.
   */
  delete: oc
    .meta(requires("account:write"), audits({ self: true }))
    .input(AccountDeleteInputSchema)
    .output(UserDeleteResultSchema),
};

export type MeUser = z.infer<typeof MeUserSchema>;
export type MeResponse = z.infer<typeof MeResponseSchema>;
export type AccountMe = z.infer<typeof AccountMeSchema>;
export type AccountSession = z.infer<typeof AccountSessionSchema>;
export type Grant = z.infer<typeof GrantSchema>;
export type LauncherAppItem = z.infer<typeof LauncherAppSchema>;
export type SignInMethodItem = z.infer<typeof SignInMethodSchema>;
export type SignInMethodList = z.infer<typeof SignInMethodsSchema>;

export { DISPLAY_NAME_MAX };
