// oRPC contract for remy-id admin capabilities (clients, users, audit, keys).
// The SAME zod schemas validate the legacy REST routes (src/routes/api/*.ts) and the oRPC procedures
// (src/app/routers/*.ts), so Web, CLI and MCP see one shape. Read-only procedures carry `mcp.tool`
// meta with readOnlyHint and are the only ones /api/mcp exposes (src/lib/mcp-tools.ts).
// Names and labels come from src/lib/admin-catalog.ts.
import { oc } from "@orpc/contract";
import { mcp } from "@orpc/mcp";
import { z } from "zod";
import {
  AUDIT_CATEGORIES,
  AUDIT_OUTCOMES,
  AUDIT_RETENTION_DAYS,
  AUDIT_RETENTION_MAX_DAYS,
  AUDIT_RETENTION_MIN_DAYS,
  CLIENT_SAVE_OUTCOMES,
  CLIENT_TYPES,
  DEFAULT_USER_SCOPES,
  KEY_STATUSES,
  LIST_MAX_LIMIT,
} from "../lib/admin-catalog";

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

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
  rotate: z.boolean().default(false),
});

/** What `clients.register` stores for omitted policy fields when it CREATES a client. */
export const REGISTER_CLIENT_DEFAULTS = {
  applicationType: "web",
  scopes: DEFAULT_USER_SCOPES,
  skipConsent: true,
  staffOnly: false,
} as const;

/** PATCH /api/clients body and `clients.update` input. */
export const UpdateClientInputSchema = z.object({
  clientId: z.string().min(1),
  name: z.string().min(1).optional(),
  disabled: z.boolean().optional(),
  skipConsent: z.boolean().optional(),
  staffOnly: z.boolean().optional(),
  redirectUris: z.array(z.string().min(1)).optional(),
  postLogoutRedirectUris: z.array(z.string().min(1)).optional(),
  scopes: z.array(z.string()).min(1).optional(),
  clientCredentialsScopes: z.array(z.string()).optional(),
  rotate: z.boolean().optional(),
});

export const ClientSchema = z.object({
  clientId: z.string(),
  name: z.string(),
  applicationType: ClientTypeSchema,
  disabled: z.boolean(),
  skipConsent: z.boolean(),
  staffOnly: z.boolean(),
  redirectUris: z.array(z.string()),
  postLogoutRedirectUris: z.array(z.string()),
  scopes: z.array(z.string()),
  clientCredentialsScopes: z.array(z.string()),
  grantTypes: z.array(z.string()),
  launchUrl: z.string().nullable(),
  createdAt: z.number().nullable(),
  updatedAt: z.number().nullable(),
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

// ---------------------------------------------------------------------------------------------
// Users & sessions
// ---------------------------------------------------------------------------------------------

const LimitSchema = z.number().int().min(1).max(LIST_MAX_LIMIT).optional();

export const UserListInputSchema = z.object({
  search: z.string().optional(),
  limit: LimitSchema,
});

export const AdminUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  /** Email is in ADMIN_EMAILS (labelled "Staff", see USER_ROLE_LABEL). */
  isAdmin: z.boolean(),
  activeSessions: z.number(),
  /** Unexpired OAuth access + refresh tokens held by apps for this user (revoked with sessions). */
  appTokens: z.number(),
  lastSessionAt: z.number().nullable(),
  createdAt: z.number(),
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

export const AuditEventSchema = z.object({
  id: z.string(),
  action: z.string(),
  actorEmail: z.string().nullable(),
  target: z.string().nullable(),
  detail: z.string().nullable(),
  ip: z.string().nullable(),
  country: z.string().nullable(),
  userAgent: z.string().nullable(),
  createdAt: z.number(),
  category: AuditCategorySchema,
  outcome: AuditOutcomeSchema,
});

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

export const SigningKeySchema = z.object({
  id: z.string(),
  alg: z.string(),
  crv: z.string().nullable(),
  createdAt: z.number(),
  expiresAt: z.number().nullable(),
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
        mcp.tool({
          name: "clients_list",
          title: "Remy ID OAuth clients",
          description:
            "List registered OAuth clients (web, native, service) with status, staff-only policy, redirect URIs and scopes. Never returns client secrets.",
          annotations: READ_ONLY,
        }),
      )
      .input(z.object({}))
      .output(ClientListSchema),
    register: oc.input(RegisterClientInputSchema).output(RegisterClientResultSchema),
    update: oc.input(UpdateClientInputSchema).output(UpdateClientResultSchema),
  },
  users: {
    list: oc
      .meta(
        mcp.tool({
          name: "users_list",
          title: "Remy ID users & sessions",
          description:
            "List Remy ID accounts with staff flag (ADMIN_EMAILS), active session and app token counts and last activity, plus exact totals. Optional search by email, name or id.",
          annotations: READ_ONLY,
        }),
      )
      .input(UserListInputSchema)
      .output(UserListSchema),
    revokeSessions: oc.input(RevokeSessionsInputSchema).output(RevokeSessionsResultSchema),
  },
  audit: {
    list: oc
      .meta(
        mcp.tool({
          name: "audit_list",
          title: "Remy ID audit log",
          description:
            "List recent audit events (sign-ins, OAuth client changes, key lifecycle, revoked grants) with a 24h summary. Filter by category (auth|admin), outcome (success|failure) or search text.",
          annotations: READ_ONLY,
        }),
      )
      .input(AuditListInputSchema)
      .output(AuditListSchema),
    prune: oc.input(AuditPruneInputSchema).output(AuditPruneResultSchema),
  },
  keys: {
    list: oc
      .meta(
        mcp.tool({
          name: "keys_list",
          title: "Remy ID signing keys",
          description:
            "List JWKS signing key metadata (id, algorithm, created/expires, active|retiring|expired, and which key currently signs). Never returns private keys.",
          annotations: READ_ONLY,
        }),
      )
      .input(z.object({}))
      .output(KeyListSchema),
    retire: oc.input(RetireKeyInputSchema).output(KeyListSchema),
    prune: oc.input(z.object({})).output(KeyPruneResultSchema),
  },
};

export type OAuthClient = z.infer<typeof ClientSchema>;
export type RegisterClientInput = z.infer<typeof RegisterClientInputSchema>;
export type UpdateClientInput = z.infer<typeof UpdateClientInputSchema>;
export type RegisterClientResult = z.infer<typeof RegisterClientResultSchema>;
export type UpdateClientResult = z.infer<typeof UpdateClientResultSchema>;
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
