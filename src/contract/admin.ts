// oRPC contract for remy-id admin capabilities (clients, users, audit, keys).
// The SAME zod schemas validate the legacy REST routes (src/routes/api/*.ts) and the oRPC procedures
// (src/app/routers/*.ts), so Web, CLI and MCP see one shape. Every procedure declares who may call it
// with `requires(scope)` (src/contract/access.ts, scopes in src/lib/scopes.ts); procedures whose scope
// may ride on an MCP token also name their tool there, and the tool's hints come from the scope.
// Names and labels come from src/lib/admin-catalog.ts.
import { jwksTable, oauthClientTable, userTable } from "@auth-schema";
import { oc } from "@orpc/contract";
import { auditLog } from "@schema";
import { createSelectSchema } from "void/drizzle-zod";
import { z } from "zod";
import {
  AUDIT_CATEGORIES,
  AUDIT_OUTCOMES,
  AUDIT_RETENTION_DAYS,
  AUDIT_RETENTION_MAX_DAYS,
  AUDIT_RETENTION_MIN_DAYS,
  CLIENT_DELETE_EFFECT,
  CLIENT_SAVE_OUTCOMES,
  CLIENT_TYPES,
  DEFAULT_USER_SCOPES,
  KEY_STATUSES,
  LIST_MAX_LIMIT,
  MCP_CONNECTOR_CLIENT_ID,
} from "../lib/admin-catalog";
import { requires } from "./access";
import {
  NoticeListInputSchema,
  NoticeListSchema,
  UserDeleteResultSchema,
  UserDisableInputSchema,
  UserDisableResultSchema,
  UserEnableResultSchema,
  UserMergeInputSchema,
  UserMergeResultSchema,
  UserRefInputSchema,
} from "./identity";

// ---------------------------------------------------------------------------------------------
// OAuth clients
// ---------------------------------------------------------------------------------------------

export const ClientTypeSchema = z.enum(CLIENT_TYPES);

/**
 * POST /api/clients body and `clients.register` input.
 * Policy fields are optional with NO zod default, so the server can tell "not sent" from "sent":
 * creating a client fills omitted ones from REGISTER_CLIENT_DEFAULTS (the historical REST defaults);
 * re-registering an existing `clientId` (re-sync or `rotate`) KEEPS the stored type, scopes,
 * skipConsent and staff-only policy unless the caller sends them (plans/alignment.md D2/M12).
 */
export const RegisterClientInputSchema = z.object({
  clientId: z.string().min(1).optional(),
  name: z.string().min(1),
  /** Omitted: "web" on create; an existing client keeps its type (a different type is rejected). */
  applicationType: ClientTypeSchema.optional(),
  redirectUris: z.array(z.string().min(1)).default([]),
  postLogoutRedirectUris: z.array(z.string().min(1)).optional(),
  /** Omitted or empty: the stored scopes on re-sync, DEFAULT_USER_SCOPES on create. */
  scopes: z.array(z.string()).optional(),
  /** Service clients only. Omitted or empty: the stored scopes on re-sync (required on create). */
  clientCredentialsScopes: z.array(z.string()).optional(),
  skipConsent: z.boolean().optional(),
  staffOnly: z.boolean().optional(),
  /**
   * Test sign-in (plans/remy-sport-on-remy-id.md N2): test identities (`.test`, never staff) may
   * sign in to this app with the published test code on a production Remy ID. Omitted: off on
   * create, unchanged on re-sync. Never on unless an admin sets it.
   */
  testSignIn: z.boolean().optional(),
  rotate: z.boolean().default(false),
  /**
   * Where Remy ID pushes notices about people who used the app (account disabled, enabled,
   * deleted; plans/identity-lifecycle.md): https, or http on localhost. Omitted: unchanged; "": none.
   */
  eventsUri: z.string().max(2000).optional(),
});

/** What `clients.register` stores for omitted policy fields when it CREATES a client. */
export const REGISTER_CLIENT_DEFAULTS = {
  applicationType: "web",
  scopes: DEFAULT_USER_SCOPES,
  /** Web and service clients: first party, no consent screen. */
  skipConsent: true,
  /**
   * Native (public) clients show the consent screen (once per set of scopes): another app can
   * claim the same custom scheme and would otherwise get a code silently (RFC 8252 §8.6,
   * plans/native-apps.md "Consent"). Existing native clients keep what they have.
   */
  nativeSkipConsent: false,
  staffOnly: false,
  testSignIn: false,
} as const;

/** PATCH /api/clients body and `clients.update` input. */
export const UpdateClientInputSchema = z.object({
  clientId: z.string().min(1),
  name: z.string().min(1).optional(),
  disabled: z.boolean().optional(),
  skipConsent: z.boolean().optional(),
  staffOnly: z.boolean().optional(),
  /** Test sign-in on or off (see RegisterClientInputSchema). */
  testSignIn: z.boolean().optional(),
  redirectUris: z.array(z.string().min(1)).optional(),
  postLogoutRedirectUris: z.array(z.string().min(1)).optional(),
  scopes: z.array(z.string()).min(1).optional(),
  clientCredentialsScopes: z.array(z.string()).optional(),
  rotate: z.boolean().optional(),
  /** The app's events URL (see RegisterClientInputSchema); "" removes it. */
  eventsUri: z.string().max(2000).optional(),
});

/**
 * An `oauthClient` row (from the table, plans/typed-data.md; never its secret) as Remy ID shows it:
 * JSON lists decoded, times in milliseconds, a name and flags always filled in. Plus its policy,
 * launch URL and events URL. Picked in the order GET /api/clients has always answered (the REST face).
 */
export const ClientSchema = createSelectSchema(oauthClientTable, {
  name: z.string(),
  applicationType: ClientTypeSchema,
  disabled: z.boolean(),
  skipConsent: z.boolean(),
  redirectUris: z.array(z.string()),
  postLogoutRedirectUris: z.array(z.string()),
  scopes: z.array(z.string()),
  clientCredentialsScopes: z.array(z.string()),
  grantTypes: z.array(z.string()),
  createdAt: z.number().nullable(),
  updatedAt: z.number().nullable(),
})
  .extend({
    staffOnly: z.boolean(),
    /** Test identities may sign in to it on a production Remy ID (N2; false for service clients). */
    testSignIn: z.boolean(),
    launchUrl: z.string().nullable(),
    /** Where Remy ID pushes notices about the app's people (null: none); set by clients.list/update. */
    eventsUri: z.string().nullable().optional(),
  })
  .pick({
    clientId: true,
    name: true,
    applicationType: true,
    disabled: true,
    skipConsent: true,
    staffOnly: true,
    testSignIn: true,
    redirectUris: true,
    postLogoutRedirectUris: true,
    scopes: true,
    clientCredentialsScopes: true,
    grantTypes: true,
    launchUrl: true,
    createdAt: true,
    updatedAt: true,
    eventsUri: true,
  });

export const ClientListSchema = z.object({ clients: z.array(ClientSchema) });

/** What `clients.register` did: new client, re-synced existing client, or rotated its secret. */
export const ClientSaveOutcomeSchema = z.enum(CLIENT_SAVE_OUTCOMES);

export const RegisterClientResultSchema = z.object({
  outcome: ClientSaveOutcomeSchema,
  clientId: z.string(),
  /** Plain secret, shown exactly once (null for native clients and plain updates). */
  clientSecret: z.string().nullable(),
});

export const UpdateClientResultSchema = z.object({
  client: ClientSchema,
  /** Plain secret after `rotate: true`, shown exactly once; otherwise null. */
  clientSecret: z.string().nullable(),
});

/** `clients.delete` input: a client that is already disabled (plans/alignment.md D12). */
export const DeleteClientInputSchema = z.object({ clientId: z.string().min(1) });

export const DeleteClientResultSchema = z.object({
  ok: z.literal(true),
  clientId: z.string(),
  name: z.string(),
  /** Rows removed with the client (its staff-only policy and resource links go too). */
  accessTokens: z.number(),
  refreshTokens: z.number(),
  consents: z.number(),
});

// ---------------------------------------------------------------------------------------------
// Users & sessions
// ---------------------------------------------------------------------------------------------

const LimitSchema = z.number().int().min(1).max(LIST_MAX_LIMIT).optional();

export const UserListInputSchema = z.object({
  search: z.string().optional(),
  limit: LimitSchema,
});

/**
 * A `user` row (from the table, plans/typed-data.md), creation time in milliseconds, plus its staff
 * flag, sessions, app tokens and state. Picked in the order GET /api/users has always answered.
 */
export const AdminUserSchema = createSelectSchema(userTable, { createdAt: z.number() })
  .extend({
    /** Email is in ADMIN_EMAILS (labelled "Staff", see USER_ROLE_LABEL). */
    isAdmin: z.boolean(),
    activeSessions: z.number(),
    /** Unexpired OAuth access + refresh tokens held by apps for this user (revoked with sessions). */
    appTokens: z.number(),
    lastSessionAt: z.number().nullable(),
    /** Where the most recently active session started, e.g. "Bangkok, Thailand · AIS Fibre" (src/lib/place.ts). */
    lastSessionPlace: z.string().nullable(),
    /**
     * A test identity: a `.test` address that isn't staff, which signs in with the published test code
     * on a production Remy ID, only to apps with test sign-in on (N2); set by users.list.
     */
    testIdentity: z.boolean().optional(),
    /** Disabled everywhere (users.disable; plans/identity-lifecycle.md); set by users.list. */
    disabled: z.boolean().optional(),
    disabledAt: z.number().nullable().optional(),
  })
  .pick({
    id: true,
    name: true,
    email: true,
    emailVerified: true,
    isAdmin: true,
    activeSessions: true,
    appTokens: true,
    lastSessionAt: true,
    lastSessionPlace: true,
    createdAt: true,
    testIdentity: true,
    disabled: true,
    disabledAt: true,
  });

export const UserListSchema = z.object({
  users: z.array(AdminUserSchema),
  /** Users matching the search (all users without one); `users` is the first `limit` of them. */
  matched: z.number(),
  /** Exact counts over the whole user table (SQL COUNT, no row cap). */
  summary: z.object({
    totalUsers: z.number(),
    adminUsers: z.number(),
    activeSessions: z.number(),
    /** Disabled identities (set by users.list). */
    disabledUsers: z.number().optional(),
  }),
});

export const RevokeSessionsInputSchema = z.object({ userId: z.string().min(1) });
/** `users.revokeSessions` removes the user's sessions AND their apps' OAuth tokens (D5). */
export const RevokeSessionsResultSchema = z.object({
  ok: z.literal(true),
  userId: z.string(),
  /** Rows removed: Remy ID browser sessions, OAuth access tokens, OAuth refresh tokens. */
  sessions: z.number(),
  accessTokens: z.number(),
  refreshTokens: z.number(),
});

// ---------------------------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------------------------

export const AuditCategorySchema = z.enum(AUDIT_CATEGORIES);
export const AuditOutcomeSchema = z.enum(AUDIT_OUTCOMES);

export const AuditListInputSchema = z.object({
  category: AuditCategorySchema.optional(),
  outcome: AuditOutcomeSchema.optional(),
  search: z.string().optional(),
  limit: LimitSchema,
});

/** A row of the audit log (from the table, plans/typed-data.md), plus its derived category and outcome. */
export const AuditEventSchema = createSelectSchema(auditLog)
  .pick({
    id: true,
    action: true,
    actorEmail: true,
    target: true,
    detail: true,
    ip: true,
    country: true,
    userAgent: true,
    createdAt: true,
  })
  .extend({ category: AuditCategorySchema, outcome: AuditOutcomeSchema });

export const AuditSummarySchema = z.object({
  total: z.number(),
  succeeded: z.number(),
  failed: z.number(),
  auth: z.number(),
  admin: z.number(),
});

export const AuditListSchema = z.object({
  events: z.array(AuditEventSchema),
  /** Events matching the filters across the whole log; `events` is the newest `limit` of them. */
  matched: z.number(),
  /** Exact counts over the last 24 hours (SQL COUNT, no row cap). */
  summary24h: AuditSummarySchema,
});

export const AuditPruneInputSchema = z.object({
  days: z
    .number()
    .int()
    .min(AUDIT_RETENTION_MIN_DAYS)
    .max(AUDIT_RETENTION_MAX_DAYS)
    .default(AUDIT_RETENTION_DAYS),
});

/** Legacy REST body for POST /api/audit. */
export const AuditPruneRestSchema = AuditPruneInputSchema.extend({ action: z.literal("prune") });

export const AuditPruneResultSchema = z.object({ deleted: z.number(), days: z.number() });

// ---------------------------------------------------------------------------------------------
// Signing keys (JWKS metadata only — private keys never leave D1)
// ---------------------------------------------------------------------------------------------

export const KeyStatusSchema = z.enum(KEY_STATUSES);

/** A `jwks` row's metadata (from the table, plans/typed-data.md; never the key), times in milliseconds. */
export const SigningKeySchema = createSelectSchema(jwksTable, {
  /** Never null: a row without one is EdDSA, Better Auth's default. */
  alg: z.string(),
  createdAt: z.number(),
  expiresAt: z.number().nullable(),
})
  .pick({ id: true, alg: true, crv: true, createdAt: true, expiresAt: true })
  .extend({
    /** active = no expiry scheduled, retiring = expires in the future, expired = past expiresAt. */
    status: KeyStatusSchema,
    /** The key new tokens are signed with: the newest unexpired key, even while it is retiring. */
    signing: z.boolean(),
  });

export const KeyListSchema = z.object({ keys: z.array(SigningKeySchema) });
export const RetireKeyInputSchema = z.object({ keyId: z.string().min(1) });
/** `keys.prune` also reports how many expired keys it removed. */
export const KeyPruneResultSchema = KeyListSchema.extend({ pruned: z.number() });

/** Legacy REST body for POST /api/keys. */
export const KeyActionRestSchema = z.discriminatedUnion("action", [
  RetireKeyInputSchema.extend({ action: z.literal("retire") }),
  z.object({ action: z.literal("prune") }),
]);

// ---------------------------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------------------------

export const adminContract = {
  clients: {
    list: oc
      .meta(
        requires("clients:read", {
          name: "clients_list",
          title: "Remy ID OAuth clients",
          description:
            "List registered OAuth clients (web, native, service) with status, staff-only policy, redirect URIs and scopes. Never returns client secrets.",
        }),
      )
      .input(z.object({}))
      .output(ClientListSchema),
    register: oc
      .meta(requires("clients:write"))
      .input(RegisterClientInputSchema)
      .output(RegisterClientResultSchema),
    update: oc
      .meta(requires("clients:write"))
      .input(UpdateClientInputSchema)
      .output(UpdateClientResultSchema),
    delete: oc
      .meta(
        requires("clients:delete", {
          name: "clients_delete",
          title: "Delete a disabled Remy ID OAuth client",
          description: `Delete one OAuth client that an admin has ALREADY DISABLED (admins only, audited). ${CLIENT_DELETE_EFFECT} Only works on disabled clients; an active client is refused. Disabling is done by a human, in the Web admin (/admin/clients → Manage → Disable) or with \`bun run admin clients disable <clientId>\`: this tool cannot disable or enable a client, so ask the person to disable it first. Check clients_list first (the client must show disabled: true). ${MCP_CONNECTOR_CLIENT_ID}, this MCP connector's own client, is refused: setup_remove (or \`bun run setup mcp -- --remove\`) removes it.`,
        }),
      )
      .input(DeleteClientInputSchema)
      .output(DeleteClientResultSchema),
  },
  users: {
    list: oc
      .meta(
        requires("users:read", {
          name: "users_list",
          title: "Remy ID users & sessions",
          description:
            "List Remy ID accounts with staff flag (ADMIN_EMAILS), active session and app token counts and last activity, plus exact totals. Optional search by email, name or id.",
        }),
      )
      .input(UserListInputSchema)
      .output(UserListSchema),
    revokeSessions: oc
      .meta(requires("users:revoke"))
      .input(RevokeSessionsInputSchema)
      .output(RevokeSessionsResultSchema),
    /** No sign-in anywhere, sessions and app tokens revoked, apps told; never ADMIN_EMAILS. */
    disable: oc
      .meta(requires("users:disable"))
      .input(UserDisableInputSchema)
      .output(UserDisableResultSchema),
    /** Lets a disabled identity sign in again; apps told. */
    enable: oc
      .meta(requires("users:disable"))
      .input(UserRefInputSchema)
      .output(UserEnableResultSchema),
    /** Deletes a disabled identity (never ADMIN_EMAILS); audit kept, apps told. */
    delete: oc
      .meta(requires("users:delete"))
      .input(UserRefInputSchema)
      .output(UserDeleteResultSchema),
    /**
     * Two Remy IDs of one person: the merged one's sign-in methods move to the kept one, then it is
     * deleted and its apps are told (`identity-merged`); never an ADMIN_EMAILS identity merged away.
     */
    merge: oc
      .meta(requires("users:merge"))
      .input(UserMergeInputSchema)
      .output(UserMergeResultSchema),
  },
  audit: {
    list: oc
      .meta(
        requires("audit:read", {
          name: "audit_list",
          title: "Remy ID audit log",
          description:
            "List recent audit events (sign-ins, OAuth client changes, key lifecycle, revoked grants) with a 24h summary. Filter by category (auth|admin), outcome (success|failure) or search text.",
        }),
      )
      .input(AuditListInputSchema)
      .output(AuditListSchema),
    prune: oc
      .meta(requires("audit:prune"))
      .input(AuditPruneInputSchema)
      .output(AuditPruneResultSchema),
    notices: oc
      .meta(
        requires("audit:read", {
          name: "audit_notices",
          title: "Remy ID notices to apps",
          description:
            "List the notices Remy ID sent apps about people (account disabled, enabled, deleted, email changed, merged) with their delivery status (pending, delivered, failed, superseded), attempts and last error, plus counts by status. Filter by status. Notices are retried for 24 hours. Also lists the Sign in with Apple revokes a deletion or disconnect could not finish yet (retried for 24 hours; never the token).",
        }),
      )
      .input(NoticeListInputSchema)
      .output(NoticeListSchema),
  },
  keys: {
    list: oc
      .meta(
        requires("keys:read", {
          name: "keys_list",
          title: "Remy ID signing keys",
          description:
            "List JWKS signing key metadata (id, algorithm, created/expires, active|retiring|expired, and which key currently signs). Never returns private keys.",
        }),
      )
      .input(z.object({}))
      .output(KeyListSchema),
    retire: oc.meta(requires("keys:write")).input(RetireKeyInputSchema).output(KeyListSchema),
    prune: oc.meta(requires("keys:prune")).input(z.object({})).output(KeyPruneResultSchema),
  },
};

export type OAuthClient = z.infer<typeof ClientSchema>;
export type RegisterClientInput = z.infer<typeof RegisterClientInputSchema>;
export type UpdateClientInput = z.infer<typeof UpdateClientInputSchema>;
export type RegisterClientResult = z.infer<typeof RegisterClientResultSchema>;
export type UpdateClientResult = z.infer<typeof UpdateClientResultSchema>;
export type DeleteClientResult = z.infer<typeof DeleteClientResultSchema>;
export type AdminUser = z.infer<typeof AdminUserSchema>;
export type UserList = z.infer<typeof UserListSchema>;
export type UserListInput = z.infer<typeof UserListInputSchema>;
export type AuditEventItem = z.infer<typeof AuditEventSchema>;
export type AuditSummary = z.infer<typeof AuditSummarySchema>;
export type AuditList = z.infer<typeof AuditListSchema>;
export type AuditListInput = z.infer<typeof AuditListInputSchema>;
export type SigningKey = z.infer<typeof SigningKeySchema>;
export type KeyList = z.infer<typeof KeyListSchema>;
export type KeyPruneResult = z.infer<typeof KeyPruneResultSchema>;
export type RevokeSessionsResult = z.infer<typeof RevokeSessionsResultSchema>;
