// oRPC contract for the "add app" item (plans/mobile-sign-in.md, "The 'add app' item"): one item per
// Remy app, covering its Remy ID clients and its phone identities. apps.add creates what apps.remove
// takes away, the same from CLI (`bun run setup app …`), Web (/admin/apps) and MCP (apps_list,
// apps_check by default; apps_remove opt-in; adding and changing never on a token).
// Logic: src/lib/app-registry.ts. No app id is final yet: changing one is apps.update (keeps the
// clients and their tokens) or apps.remove + apps.add. An app's own columns are derived from its
// table in @schema (plans/typed-data.md); its platforms and the rest are computed.
import { oc } from "@orpc/contract";
import { app } from "@schema";
import { createSelectSchema } from "void/drizzle-zod";
import { z } from "zod";
import { audits, requires } from "./access";
import { SetupStepSchema } from "./steps";

/** The app's Remy-side key: lowercase, also the default client id stem ("remy-sport"). */
export const AppIdSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z][a-z0-9-]{1,62}$/,
    "An app id is 2 to 63 lowercase letters, digits or hyphens, starting with a letter (e.g. remy-sport).",
  );

export const AppIosInputSchema = z.object({
  /** The iPhone/iPad bundle id, e.g. net.ubuntusoftware.remysport (placeholders until final). */
  bundleId: z.string().trim().min(3).max(155),
  /** Native Sign in with Apple (the token-exchange grant). The default for iPhone apps. */
  apple: z.boolean().default(true),
  /** A Google iOS OAuth client, only for a direct native Google button later (not needed now). */
  googleIosClientId: z.string().trim().optional(),
});

export const AppAndroidInputSchema = z.object({
  /** The Android package name. */
  packageName: z.string().trim().min(3).max(155),
  /** Google Android OAuth clients, only for native Google later (not needed now). */
  googleClientIds: z.array(z.string().trim().min(1)).default([]),
  /** Signing-certificate SHA-1s (debug, upload, Play App Signing), for those clients. */
  certSha1s: z.array(z.string().trim().min(1)).default([]),
});

export const AppDesktopInputSchema = z.object({
  /** The desktop app may also sign in through http://127.0.0.1 (loopback). */
  loopback: z.boolean(),
});

/** apps.add: the whole app; adding it again with the same id updates it (idempotent). */
export const AddAppInputSchema = z.object({
  id: AppIdSchema,
  name: z.string().trim().min(1).max(100),
  /** Its confidential web client (registered through the same code as clients.register). */
  web: z
    .object({
      clientId: z.string().trim().min(1).optional(),
      redirectUris: z.array(z.string().min(1)).min(1),
      logoutRedirectUris: z.array(z.string().min(1)).optional(),
      eventsUri: z.string().max(2000).optional(),
    })
    .optional(),
  /** Its public PKCE client for the phone and desktop apps, and their identities. */
  native: z
    .object({
      /** Default `<id>-app`. */
      clientId: z.string().trim().min(1).optional(),
      eventsUri: z.string().max(2000).optional(),
      ios: AppIosInputSchema.optional(),
      android: AppAndroidInputSchema.optional(),
      desktop: AppDesktopInputSchema.optional(),
    })
    .optional(),
  /**
   * Its clients are first party: an app the operator runs itself, whose ID tokens and userinfo
   * carry the `staff` claim (src/lib/staff-claim.ts). Off for a new app, as for any new client;
   * left as it is when omitted.
   */
  firstParty: z.boolean().optional(),
});

/** apps.update: only what is sent changes; `null` removes a platform. */
export const UpdateAppInputSchema = z.object({
  id: AppIdSchema,
  name: z.string().trim().min(1).max(100).optional(),
  ios: AppIosInputSchema.nullable().optional(),
  android: AppAndroidInputSchema.nullable().optional(),
  desktop: AppDesktopInputSchema.nullable().optional(),
  /** The native client's events URL; "" removes it. */
  eventsUri: z.string().max(2000).optional(),
  /** Marks every client of the app first party (the `staff` claim), or not. */
  firstParty: z.boolean().optional(),
});

export const AppRefInputSchema = z.object({ id: AppIdSchema });

export const AppClientStateSchema = z.object({
  clientId: z.string(),
  kind: z.enum(["native", "web"]),
  /** ok · missing (deleted outside apps.*) · disabled · drifted (redirects or grants differ). */
  state: z.enum(["ok", "missing", "disabled", "drifted"]),
  detail: z.string(),
  /** First party: its ID tokens and userinfo carry the `staff` claim. */
  firstParty: z.boolean(),
});

/** An `app` row (its key, name and client ids), plus its platforms and what is derived from them. */
export const AppSchema = createSelectSchema(app)
  .pick({
    id: true,
    name: true,
    webClientId: true,
    nativeClientId: true,
    createdAt: true,
    updatedAt: true,
  })
  .extend({
    ios: z
      .object({
        bundleId: z.string(),
        apple: z.boolean(),
        googleIosClientId: z.string().nullable(),
      })
      .nullable(),
    android: z
      .object({
        packageName: z.string(),
        googleClientIds: z.array(z.string()),
        certSha1s: z.array(z.string()),
      })
      .nullable(),
    desktop: z.object({ loopback: z.boolean() }).nullable(),
    /** Derived, never typed in: the native client's redirect URIs and grants. */
    redirectUris: z.array(z.string()),
    grantTypes: z.array(z.string()),
    /** Derived: the `aud` values the token-exchange grant accepts for this app. */
    appleAudiences: z.array(z.string()),
    googleAudiences: z.array(z.string()),
    /** Derived: the Google `azp` values (which app asked) the grant accepts. */
    googleAuthorizedParties: z.array(z.string()),
    /**
     * Derived: the app's resource (`api://<id>`), which its apps send as `resource` and its API
     * checks as the access token's `aud` (src/lib/app-resource.ts).
     */
    resource: z.string(),
    /** The Remy ID side of each client. */
    clients: z.array(AppClientStateSchema),
    /** Derived: every client of the app is first party (apps.add / apps.update `firstParty`). */
    firstParty: z.boolean(),
    /** What is wrong on the Remy ID side (empty when nothing). */
    problems: z.array(z.string()),
  });

export const AppListSchema = z.object({ apps: z.array(AppSchema) });

/** What an app pastes into `plugins.remy-id` (clients/README.md), from apps.add and apps.update. */
export const AppConfigSchema = z.object({
  /** Remy ID's origin (the client finds the issuer through discovery). */
  issuer: z.string(),
  clientId: z.string().nullable(),
  redirectUri: z.string().nullable(),
  loopbackRedirectUri: z.string().nullable(),
  nativeApple: z.boolean(),
  /** Remy ID's Google web client, which native Google would pass as serverClientId (null: off). */
  googleServerClientId: z.string().nullable(),
  /**
   * The app's resource: its apps ask for it (`resource`, in tauriConf too), so their access tokens
   * are JWTs with this `aud`, which the app's API checks locally against Remy ID's JWKS.
   */
  resource: z.string(),
  /** The `plugins` block for tauri.conf.json, as JSON text. */
  tauriConf: z.string(),
});

export const AddAppResultSchema = z.object({
  outcome: z.enum(["created", "updated"]),
  app: AppSchema,
  /** The web client's secret, shown exactly once when it was created; otherwise null. */
  webClientSecret: z.string().nullable(),
  /** What is left in the Apple and Google consoles, then the check. */
  steps: z.array(SetupStepSchema),
  config: AppConfigSchema,
});

export const UpdateAppResultSchema = z.object({
  app: AppSchema,
  steps: z.array(SetupStepSchema),
  config: AppConfigSchema,
});

export const AppCheckSchema = z.object({
  id: z.string(),
  ok: z.boolean(),
  checks: z.array(
    z.object({
      subject: z.string(),
      status: z.enum(["ok", "warn", "missing"]),
      message: z.string(),
    }),
  ),
});

export const RemoveAppResultSchema = z.object({
  ok: z.literal(true),
  id: z.string(),
  name: z.string(),
  /** Each client deleted, with what went with it. */
  clients: z.array(
    z.object({
      clientId: z.string(),
      accessTokens: z.number(),
      refreshTokens: z.number(),
      consents: z.number(),
    }),
  ),
  /** Token-exchange redemption rows removed. */
  redemptions: z.number(),
  /**
   * Apple tokens people got through the app: revoked at Apple, or (failed) kept for the cron's
   * retries for 24 hours (listed by audit.notices); the rows are deleted either way.
   */
  appleGrants: z.object({ revoked: z.number(), failed: z.number(), deleted: z.number() }),
  /** What to undo in the Apple and Google consoles. */
  steps: z.array(SetupStepSchema),
});

export const appsContract = {
  list: oc
    .meta(
      requires("apps:read", {
        name: "apps_list",
        title: "Remy apps on Remy ID",
        description:
          "List the Remy apps registered for phone and desktop sign-in (the 'add app' item): each app's Remy ID clients and their state, its iPhone bundle id (with native Sign in with Apple on or off), Android package, desktop loopback, and the token audiences derived from them, plus any problem on the Remy ID side. No network calls; apps_check asks Apple. Never returns secrets.",
      }),
    )
    .input(z.object({}))
    .output(AppListSchema),
  check: oc
    .meta(
      requires("apps:read", {
        name: "apps_check",
        title: "Check one Remy app",
        description:
          "Run the checks for one app (id from apps_list): its Remy ID clients exist, are enabled and have the right redirect URIs and grants, and Apple accepts a client secret for its bundle id (Sign in with Apple on for its App ID, grouped with Remy ID's primary App ID). Read-only.",
      }),
    )
    .input(AppRefInputSchema)
    .output(AppCheckSchema),
  add: oc
    .meta(requires("apps:write"), audits({ input: "id" }))
    .input(AddAppInputSchema)
    .output(AddAppResultSchema),
  update: oc
    .meta(requires("apps:write"), audits({ input: "id" }))
    .input(UpdateAppInputSchema)
    .output(UpdateAppResultSchema),
  remove: oc
    .meta(
      requires("apps:remove", {
        name: "apps_remove",
        title: "Remove a Remy app",
        description:
          "Remove one app (admins only, audited) whose Remy ID clients a person has ALREADY DISABLED (Web /admin/clients → Disable, or `bun run admin clients disable <clientId>`); an app with an active client is refused, and this tool cannot disable one. Deletes its clients with their tokens and consents (everyone signed in to the app through Remy ID is signed out), its registry rows and its token-exchange records, and revokes at Apple the Sign in with Apple tokens people got through it. Returns the console steps left (untick Sign in with Apple on its App ID; delete its Google clients, if any). Can't be undone: adding the app again creates new clients.",
      }),
    )
    .meta(audits({ input: "id" }))
    .input(AppRefInputSchema)
    .output(RemoveAppResultSchema),
};

export type AppView = z.infer<typeof AppSchema>;
export type AddAppInput = z.infer<typeof AddAppInputSchema>;
export type UpdateAppInput = z.infer<typeof UpdateAppInputSchema>;
export type AddAppResult = z.infer<typeof AddAppResultSchema>;
export type UpdateAppResult = z.infer<typeof UpdateAppResultSchema>;
export type RemoveAppResult = z.infer<typeof RemoveAppResultSchema>;
export type AppCheck = z.infer<typeof AppCheckSchema>;
export type AppConfig = z.infer<typeof AppConfigSchema>;
export type AppClientState = z.infer<typeof AppClientStateSchema>;
