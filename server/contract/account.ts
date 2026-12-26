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
  passkeyTable,
  sessionTable,
  userTable,
} from "@auth-schema";
import { oc } from "@orpc/contract";
import { auditLog } from "@schema";
import { createSelectSchema } from "void/drizzle-zod";
import { z } from "zod";
import {
  EXPORT_FORMAT,
  SIGN_IN_METHODS,
  SIGN_IN_OUTCOMES,
} from "../lib/account/account-data-types";
import {
  ADDRESS_BLOCKERS,
  CONNECTABLE_PROVIDERS,
  DISCONNECT_BLOCKERS,
  EMAIL_CODE_REASONS,
  DISPLAY_NAME_MAX,
} from "../lib/auth/sign-in-method-types";
import { locales } from "../lib/shared/locale";
import { PASSKEY_BLOCKERS, PASSKEY_NAME_MAX } from "../lib/auth/passkey-types";
import { anonymous, audits, requires } from "./access";
import { AccountDeleteInputSchema, ProviderRevokeSchema, UserDeleteResultSchema } from "./identity";
import { PageInputSchema, pageOf } from "./paging";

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
  /** The session's person is staff: in ADMIN_EMAILS or added in /admin/users (labelled "Staff"). */
  isAdmin: z.boolean(),
  user: MeUserSchema.nullable(),
});

/** `account.me`: the same, plus every scope the caller holds (pages hide what they can't do). */
export const AccountMeSchema = MeResponseSchema.extend({
  /** Remy ID scopes (src/lib/scopes.ts), e.g. ["account:read", "account:write", "clients:read", …]. */
  scopes: z.array(z.string()),
  /**
   * Who a caller without a browser session acts as: the person behind a command-line sign-in or a
   * token, or the address the signed CLI acts as. Absent or null for a session and for anonymous.
   */
  actingAs: z.string().nullable().optional(),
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

/**
 * One sign-in to the caller's account, or a failed or refused one: an `audit_log` row whose actor is
 * their address (from the table, plans/typed-data.md), plus what is shown about it. Never the row's
 * words (`detail`), which are for staff.
 */
export const SignInEventSchema = createSelectSchema(auditLog)
  .pick({ id: true, createdAt: true, ip: true, country: true, userAgent: true })
  .extend({
    outcome: z.enum(SIGN_IN_OUTCOMES),
    /** How: "email-otp", "google", "apple"; null when the row doesn't say. */
    method: z.enum(SIGN_IN_METHODS).nullable(),
    /** "Chrome on macOS". */
    device: z.string(),
  });

/**
 * One of the caller's passkeys: its `passkey` row (from the table, plans/typed-data.md; never the
 * public key or the credential id), the time in milliseconds, plus what is shown and allowed.
 */
export const PasskeySchema = createSelectSchema(passkeyTable, {
  name: z.string().nullable(),
  createdAt: z.number().nullable(),
})
  .pick({ id: true, name: true, backedUp: true, createdAt: true })
  .extend({
    /** The password manager or device that holds it, when its model is known ("iCloud Keychain"). */
    authenticator: z.string().nullable(),
    canRemove: z.boolean(),
    /** Why not: it is the only way in. */
    blockedReason: z.enum(PASSKEY_BLOCKERS).optional(),
  });

export const PasskeyListSchema = z.object({
  passkeys: z.array(PasskeySchema),
  /** The most a person may have. */
  limit: z.number().int(),
  /** This device signed in within 24 hours (adding and removing a passkey need it). */
  signInFresh: z.boolean(),
});

/** A passkey in the export: what the list shows, without what it allows. */
export const ExportPasskeySchema = PasskeySchema.pick({
  id: true,
  name: true,
  authenticator: true,
  backedUp: true,
  createdAt: true,
});

/** A new address as typed (account.email.change.*): an email address, lower-cased. */
const NewEmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

/** What changing the address answers (account.email.use, account.email.change.confirm). */
const EmailChangedSchema = z.object({
  ok: z.literal(true),
  email: z.string(),
  previousEmail: z.string(),
  notified: z.array(z.object({ clientId: z.string(), name: z.string() })),
  noEventsUri: z.array(z.object({ clientId: z.string(), name: z.string() })),
});

/** A list in the export that can grow: the newest `limit` at most, and whether more were left out. */
function cappedList<Item extends z.ZodType>(item: Item) {
  return z.object({
    items: z.array(item),
    /** The most this export carries. */
    limit: z.number().int(),
    /** True when the person has more than `limit`: the oldest were left out. */
    truncated: z.boolean(),
  });
}

/** The caller's `user` row (from the table), times in milliseconds. */
export const ExportProfileSchema = createSelectSchema(userTable, {
  createdAt: z.number(),
  updatedAt: z.number(),
}).pick({
  id: true,
  email: true,
  name: true,
  emailVerified: true,
  image: true,
  locale: true,
  createdAt: true,
  updatedAt: true,
});

/** One linked sign-in method (an `account` row, from the table): never its tokens. */
export const ExportMethodSchema = createSelectSchema(accountTable, { createdAt: z.number() })
  .pick({ providerId: true, accountId: true, createdAt: true })
  .extend({
    /** "Google", "Apple", "Apple · Hide My Email". */
    label: z.string(),
    /** The address the provider gave with this link, if any. */
    address: z.string().nullable(),
    addressVerified: z.boolean(),
  });

/** One of the caller's own audit rows (from the table): what they did and their sign-ins. */
export const ExportActivitySchema = createSelectSchema(auditLog)
  .pick({
    id: true,
    action: true,
    status: true,
    createdAt: true,
    ip: true,
    country: true,
    userAgent: true,
    procedure: true,
  })
  .extend({
    /** The sign-in method a sign-in row names; null for other rows. */
    method: z.enum(SIGN_IN_METHODS).nullable(),
  });

/**
 * `account.export`: the caller's own data in one JSON document ("Download my data"). Sessions and
 * activity can grow, so each carries at most EXPORT_LIMITS (src/lib/account-data-types.ts), newest
 * first, and says when it was cut. Activity is kept for `activity.keptDays` days.
 */
export const AccountExportSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  /** When this export was made (ms). */
  exportedAt: z.number(),
  profile: ExportProfileSchema,
  signInMethods: z.array(ExportMethodSchema),
  /** The caller's passkeys (never the key itself). */
  passkeys: z.array(ExportPasskeySchema),
  /** The apps the caller allowed to use their account (consents). */
  connectedApps: z.array(GrantSchema),
  sessions: cappedList(AccountSessionSchema),
  activity: cappedList(ExportActivitySchema).extend({
    /** Audit rows are deleted after this many days. */
    keptDays: z.number().int(),
  }),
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
      .output(EmailChangedSchema),
    /**
     * A new address by code (src/lib/email-change.ts): `start` sends a 6-digit code to it, `confirm`
     * checks the code and moves the account there; the caller's apps are told
     * (`identifier-changed`) and both addresses get a security notice. The session must have signed
     * in within 24 hours; never a staff address. An address another Remy ID has gets no code and the
     * same answer. Refusals carry `data.reason` (src/lib/account-refusal.ts).
     */
    change: {
      start: oc
        .meta(requires("account:write"), audits({ self: true }))
        .input(z.object({ email: NewEmailSchema }))
        .output(z.object({ ok: z.literal(true), sentTo: z.string(), delayed: z.boolean() })),
      confirm: oc
        .meta(requires("account:write"), audits({ self: true }))
        .input(
          z.object({
            email: NewEmailSchema,
            code: z
              .string()
              .trim()
              .regex(/^\d{6}$/),
          }),
        )
        .output(EmailChangedSchema),
    },
  },
  /**
   * The caller's passkeys (src/lib/passkeys.ts). Adding one and signing in with one are Better
   * Auth's WebAuthn ceremonies under /api/auth; these list, name and remove them. Refusals carry
   * `data.reason` (src/lib/account-refusal.ts).
   */
  passkeys: {
    list: oc.meta(requires("account:read")).input(z.object({})).output(PasskeyListSchema),
    /** A new name for one passkey (trimmed, 1–100 characters). */
    rename: oc
      .meta(requires("account:write"), audits({ input: "passkeyId" }))
      .input(
        z.object({
          passkeyId: z.string().min(1),
          name: z.string().trim().min(1).max(PASSKEY_NAME_MAX),
        }),
      )
      .output(z.object({ ok: z.literal(true), passkeyId: z.string(), name: z.string() })),
    /** Removes one passkey: the session must have signed in within 24 hours, never the last way in. */
    remove: oc
      .meta(requires("account:write"), audits({ input: "passkeyId" }))
      .input(z.object({ passkeyId: z.string().min(1) }))
      .output(z.object({ ok: z.literal(true), passkeyId: z.string() })),
  },
  /**
   * The caller's recent sign-ins, failed sign-ins and refused ones (a disabled account), newest
   * first, from the audit log: the rows whose actor is their current address, kept for
   * AUDIT_RETENTION_DAYS. Paged (src/contract/paging.ts).
   */
  signIns: {
    list: oc
      .meta(requires("account:read"))
      .input(PageInputSchema)
      .output(
        pageOf(SignInEventSchema).extend({
          /** Audit rows are deleted after this many days, so the history goes back this far. */
          keptDays: z.number().int(),
        }),
      ),
  },
  /**
   * The caller's own data as one JSON document ("Download my data"): profile, sign-in methods
   * (never a token), sessions, connected apps and their own activity. A read: nothing changes.
   */
  export: oc.meta(requires("account:read")).input(z.object({})).output(AccountExportSchema),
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
export type SignInEvent = z.infer<typeof SignInEventSchema>;
export type AccountExport = z.infer<typeof AccountExportSchema>;
export type PasskeyItem = z.infer<typeof PasskeySchema>;
export type PasskeyList = z.infer<typeof PasskeyListSchema>;

export { DISPLAY_NAME_MAX };
