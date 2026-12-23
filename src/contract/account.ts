// oRPC contract for /account: who is calling (`me`), and the signed-in person's own app launcher,
// connected apps and sessions. Self-service, not admin: apart from `me` (anyone may ask who they
// are) every procedure needs `account:read` or `account:write` (src/lib/scopes.ts), which only a
// browser session holds, for its own account and nobody else's; other callers are refused
// (UNAUTHORIZED) and these are never MCP tools (account scopes never ride on a token).
// tests/account-rpc.test.ts holds these rules. Implemented in src/app/routers/account.ts.
// Sign-out stays on Better Auth's own endpoint (/api/auth).
import { oc } from "@orpc/contract";
import { z } from "zod";
import { locales } from "../lib/locale";
import { anonymous, requires } from "./access";
import { AccountDeleteInputSchema, UserDeleteResultSchema } from "./identity";

/** Longest display name `account.profile.update` accepts. */
export const DISPLAY_NAME_MAX = 100;

/** Contract paths under this key are self-service (tests/admin-alignment.test.ts skips them). */
export const ACCOUNT_CONTRACT_KEY = "account";

export const MeUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  emailVerified: z.boolean(),
});

/** Who is calling, as the legacy GET /api/me has always answered. */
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

export const LauncherAppSchema = z.object({
  clientId: z.string(),
  name: z.string(),
  launchUrl: z.string(),
});

export const GrantSchema = z.object({
  clientId: z.string(),
  name: z.string(),
  scopes: z.array(z.string()),
  updatedAt: z.number().nullable(),
});

/** Where a session started, as Cloudflare named it (src/lib/place.ts). No coordinates, no postcode. */
export const SessionPlaceSchema = z.object({
  city: z.string().optional(),
  region: z.string().optional(),
  /** ISO 3166-1 alpha-2 ("TH"); Cloudflare's "XX" means unknown, "T1" Tor. */
  country: z.string().optional(),
  /** The network's name (Cloudflare's asOrganization), e.g. "AIS Fibre". */
  network: z.string().optional(),
});

export const AccountSessionSchema = z.object({
  id: z.string(),
  /** The session making this request ("This device"). */
  current: z.boolean(),
  /** "Chrome on macOS". */
  device: z.string(),
  userAgent: z.string().nullable(),
  ipAddress: z.string().nullable(),
  place: SessionPlaceSchema.nullable(),
  /** "Bangkok, Thailand · AIS Fibre"; null when the session's place is unknown (e.g. local dev). */
  placeLabel: z.string().nullable(),
  /** Milliseconds since the epoch. */
  createdAt: z.number(),
  /** Last time the session was refreshed: roughly, last active. */
  updatedAt: z.number(),
  expiresAt: z.number(),
});

export const accountContract = {
  /** Who is calling: signed in or not, staff or not, and the caller's scopes. Anyone may ask. */
  me: oc.meta(anonymous()).input(z.object({})).output(AccountMeSchema),
  profile: {
    /** Saves the caller's display name (trimmed, 1–100 characters), shared with apps they sign in to. */
    update: oc
      .meta(requires("account:write"))
      .input(z.object({ name: z.string().trim().min(1).max(DISPLAY_NAME_MAX) }))
      .output(z.object({ ok: z.literal(true), name: z.string() })),
  },
  /**
   * Saves the caller's language, one of Remy ID's 27 (plans/languages.md): Remy ID's pages and
   * emails use it, and apps get it as the OIDC `locale` claim with the profile scope.
   */
  setLocale: oc
    .meta(requires("account:write"))
    .input(z.object({ locale: z.enum(locales) }))
    .output(z.object({ ok: z.literal(true), locale: z.enum(locales) })),
  /** Enabled Remy apps to launch; staff-only apps only for staff (same rule as /api/apps). */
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
      .meta(requires("account:write"))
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
      .meta(requires("account:write"))
      .input(z.object({ sessionId: z.string().min(1) }))
      .output(z.object({ ok: z.literal(true), sessionId: z.string() })),
    /** Signs the caller out everywhere except this device. */
    revokeOthers: oc
      .meta(requires("account:write"))
      .input(z.object({}))
      .output(z.object({ ok: z.literal(true), revoked: z.number() })),
  },
  /**
   * Deletes the caller's own Remy ID ("Delete my Remy ID"): `confirm` is their email address, the
   * session must have signed in within 24 hours, never the last staff account. The apps they used
   * are told (plans/identity-lifecycle.md). The session goes with it.
   */
  delete: oc
    .meta(requires("account:write"))
    .input(AccountDeleteInputSchema)
    .output(UserDeleteResultSchema),
};

export type MeUser = z.infer<typeof MeUserSchema>;
export type MeResponse = z.infer<typeof MeResponseSchema>;
export type AccountMe = z.infer<typeof AccountMeSchema>;
export type AccountSession = z.infer<typeof AccountSessionSchema>;
export type Grant = z.infer<typeof GrantSchema>;
export type LauncherAppItem = z.infer<typeof LauncherAppSchema>;
