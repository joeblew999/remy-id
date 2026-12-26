// oRPC contract for remy-id admin capabilities (clients, users, audit, keys).
// The SAME zod schemas validate the oRPC procedures (src/app/routers/*.ts) and the one legacy REST
// route, POST /api/clients (src/app/rest-face.ts), so Web, CLI and MCP see one shape. Every
// procedure declares who may call it with `requires(scope)` (src/contract/access.ts, scopes in
// src/lib/scopes.ts); procedures whose scope may ride on an MCP token also name their tool there,
// and the tool's hints come from the scope.
// Names and labels come from src/lib/admin-catalog.ts.
import { jwksTable, oauthClientTable, userTable } from "@auth-schema";
import { oc } from "@orpc/contract";
import { auditLog, registrationCredential, staffMember } from "@schema";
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
  MCP_CONNECTOR_CLIENT_ID,
  REGISTRATION_CLIENT_ID_PATTERN,
  REGISTRATION_CREDENTIAL_STATUSES,
  REGISTRATION_LABEL_MAX,
  STAFF_CHANGE_OUTCOMES,
} from "../lib/admin/admin-catalog";
import { audits, requires } from "./access";
import { HealthReportSchema } from "./health";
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
import { CappedCountSchema, PageInputSchema, pageOf, pagedTool } from "./paging";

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
  /**
   * First party (plans/product.md stage 7): an app the operator runs itself, whose ID tokens and
   * userinfo carry the `staff` claim. Omitted: off on create, unchanged on re-sync.
   */
  firstParty: z.boolean().optional(),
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
  /** Outside apps never learn who is staff unless staff mark the app as their own. */
  firstParty: false,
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
  /** First party on or off: whether the app gets the `staff` claim (see RegisterClientInputSchema). */
  firstParty: z.boolean().optional(),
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
    /** The operator's own app: its ID tokens and userinfo carry `staff` (false for service clients). */
    firstParty: z.boolean(),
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
    firstParty: true,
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

/** `clients.list` input: a page (src/contract/paging.ts), or the one client with this id. */
export const ClientListInputSchema = PageInputSchema.extend({
  clientId: z.string().min(1).optional(),
});

/** A page of clients in client id order, plus counts over every client (capped, COUNT_CAP). */
export const ClientListSchema = pageOf(ClientSchema).extend({
  summary: z.object({ registered: CappedCountSchema, disabled: CappedCountSchema }),
});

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
// Registration credentials (plans/product.md stage 7)
// ---------------------------------------------------------------------------------------------

export const RegistrationCredentialStatusSchema = z.enum(REGISTRATION_CREDENTIAL_STATUSES);

/**
 * A `registration_credential` row (from the table, plans/typed-data.md; never the token or its
 * hash), plus whether it still works. Times in milliseconds.
 */
export const RegistrationCredentialSchema = createSelectSchema(registrationCredential)
  .pick({
    id: true,
    clientId: true,
    label: true,
    createdAt: true,
    createdBy: true,
    lastUsedAt: true,
    revokedAt: true,
    revokedBy: true,
  })
  .extend({ status: RegistrationCredentialStatusSchema });

/** `clients.credentials.list` input: a page, every credential or one client's. */
export const RegistrationCredentialListInputSchema = PageInputSchema.extend({
  clientId: z.string().min(1).optional(),
});

/** A page of credentials, newest first (same millisecond: id order). */
export const RegistrationCredentialListSchema = pageOf(RegistrationCredentialSchema);

/**
 * `clients.credentials.issue` input: the one client id the credential may register or update (it
 * need not be registered yet), and a note for staff.
 */
export const IssueRegistrationCredentialInputSchema = z.object({
  clientId: z
    .string()
    .regex(
      REGISTRATION_CLIENT_ID_PATTERN,
      "Use 1 to 128 letters, digits, dots, dashes or underscores.",
    ),
  label: z.string().trim().max(REGISTRATION_LABEL_MAX).optional(),
});

export const IssueRegistrationCredentialResultSchema = z.object({
  credential: RegistrationCredentialSchema,
  /** The credential itself, shown exactly once: only its hash is kept. */
  token: z.string(),
});

export const RevokeRegistrationCredentialInputSchema = z.object({
  credentialId: z.string().min(1),
});

// ---------------------------------------------------------------------------------------------
// Users & sessions
// ---------------------------------------------------------------------------------------------

/**
 * `users.list` input: a page (src/contract/paging.ts). `search` finds the exact Remy ID id, or the
 * addresses that start with it (any case: addresses are stored lower-case), in address order, both
 * through an index.
 */
export const UserListInputSchema = PageInputSchema.extend({
  search: z.string().optional(),
});

/**
 * A `user` row (from the table, plans/typed-data.md), creation time in milliseconds, plus its staff
 * flag, sessions, app tokens and state. Picked in the order GET /api/users has always answered.
 */
export const AdminUserSchema = createSelectSchema(userTable, { createdAt: z.number() })
  .extend({
    /**
     * Email is in ADMIN_EMAILS, the bootstrap list: always staff, and it can't be disabled, deleted
     * or merged away here.
     */
    isAdmin: z.boolean(),
    /**
     * Staff: in ADMIN_EMAILS or added in /admin/users (labelled "Staff", see USER_ROLE_LABEL); set
     * by users.list.
     */
    staff: z.boolean().optional(),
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
    staff: true,
    activeSessions: true,
    appTokens: true,
    lastSessionAt: true,
    lastSessionPlace: true,
    createdAt: true,
    testIdentity: true,
    disabled: true,
    disabledAt: true,
  });

/**
 * A page of users, newest first (same millisecond: id order), or with a search in address order,
 * plus counts (capped, COUNT_CAP).
 */
export const UserListSchema = pageOf(AdminUserSchema).extend({
  /** Users matching the search (all users without one). */
  matched: CappedCountSchema,
  /** Counts over the whole user table. */
  summary: z.object({
    totalUsers: CappedCountSchema,
    /** Exact: accounts of staff (ADMIN_EMAILS and the staff added in /admin/users). */
    adminUsers: z.number(),
    activeSessions: CappedCountSchema,
    /** Disabled identities (set by users.list). */
    disabledUsers: CappedCountSchema.optional(),
  }),
});

// ---------------------------------------------------------------------------------------------
// Staff (plans/product.md stage 8): ADMIN_EMAILS, the bootstrap list, plus the people staff add.
// ---------------------------------------------------------------------------------------------

/** An address staff add or remove: trimmed and lower-cased, as staff_member and Better Auth keep it. */
export const StaffEmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

/**
 * A `staff_member` row (from the table, plans/typed-data.md), the time in milliseconds, plus
 * whether that address has a Remy ID yet (a person can be added before they first sign in).
 */
export const StaffMemberSchema = createSelectSchema(staffMember, { addedAt: z.number() })
  .pick({ email: true, addedBy: true, addedAt: true })
  .extend({ hasAccount: z.boolean() });

/**
 * `users.staff.list`: a page of the staff added in /admin/users, in address order, plus the whole
 * bootstrap list (ADMIN_EMAILS: a handful of addresses, never paged) and how many were added.
 */
export const StaffListSchema = pageOf(StaffMemberSchema).extend({
  bootstrap: z.array(z.object({ email: z.string(), hasAccount: z.boolean() })),
  /** Staff added in /admin/users (at most STAFF_ADDED_MAX). */
  added: z.number(),
  /**
   * Set when Cloudflare Access is in front of Admin: it lets in only the staff it was given, so a
   * change here needs the command named in it (staffAccessNote).
   */
  accessNote: z.string().nullable(),
});

export const StaffChangeInputSchema = z.object({ email: StaffEmailSchema });

/** What `users.staff.add` / `users.staff.remove` did; `accessNote` as in StaffListSchema. */
export const StaffChangeResultSchema = z.object({
  email: z.string(),
  outcome: z.enum(STAFF_CHANGE_OUTCOMES),
  accessNote: z.string().nullable(),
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

/**
 * `audit.list` input: a page (src/contract/paging.ts) and its filters. `search` finds events whose
 * actor or target is exactly it (as typed or lower-case), or whose action starts with it, each
 * through an index.
 */
export const AuditListInputSchema = PageInputSchema.extend({
  category: AuditCategorySchema.optional(),
  outcome: AuditOutcomeSchema.optional(),
  search: z.string().optional(),
});

/**
 * A row of the audit log (from the table, plans/typed-data.md), plus its category (from the action)
 * and outcome (success only when its status is). `status`, `code` and `procedure` come from the
 * audit door (src/app/rpc.ts): pending before the change, then success or failed with the oRPC code.
 */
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
  .extend({ category: AuditCategorySchema, outcome: AuditOutcomeSchema })
  .extend(createSelectSchema(auditLog).pick({ status: true, code: true, procedure: true }).shape);

/**
 * The last 24 hours, counted over their newest COUNT_CAP events (an index range, never more rows):
 * exact below the cap. When `total` is COUNT_CAP, the parts describe those newest COUNT_CAP events.
 */
export const AuditSummarySchema = z.object({
  total: CappedCountSchema,
  succeeded: CappedCountSchema,
  failed: CappedCountSchema,
  auth: CappedCountSchema,
  admin: CappedCountSchema,
});

/** A page of events, newest first (same millisecond: id order), plus counts (capped, COUNT_CAP). */
export const AuditListSchema = pageOf(AuditEventSchema).extend({
  /** Events matching the filters across the whole log. */
  matched: CappedCountSchema,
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
    /**
     * next = published, starts signing at createdAt; active = no expiry scheduled; retiring = expires
     * in the future; expired = past expiresAt (src/lib/key-schedule.ts).
     */
    status: KeyStatusSchema,
    /** The key new tokens are signed with: the newest started, unexpired key, even while it is retiring. */
    signing: z.boolean(),
  });

export const KeyListSchema = z.object({ keys: z.array(SigningKeySchema) });
export const RetireKeyInputSchema = z.object({ keyId: z.string().min(1) });
export const RevokeKeyInputSchema = z.object({ keyId: z.string().min(1) });
/** `keys.prune` also reports how many expired keys it removed. */
export const KeyPruneResultSchema = KeyListSchema.extend({ pruned: z.number() });

// ---------------------------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------------------------

export const adminContract = {
  clients: {
    list: oc
      .meta(
        requires(
          "clients:read",
          pagedTool({
            name: "clients_list",
            title: "Remy ID OAuth clients",
            description:
              "List registered OAuth clients (web, native, service) in client id order with status, staff-only policy, redirect URIs and scopes, plus how many are registered and disabled. Never returns client secrets. Give `clientId` to get just that client.",
          }),
        ),
      )
      .input(ClientListInputSchema)
      .output(ClientListSchema),
    register: oc
      .meta(requires("clients:write"), audits({ input: "clientId" }))
      .input(RegisterClientInputSchema)
      .output(RegisterClientResultSchema),
    update: oc
      .meta(requires("clients:write"), audits({ input: "clientId" }))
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
      .meta(audits({ input: "clientId" }))
      .input(DeleteClientInputSchema)
      .output(DeleteClientResultSchema),
    /**
     * Registration credentials: what an app's setup script sends on POST /api/clients instead of
     * BETTER_AUTH_SECRET, good for one client id only (src/lib/registration-credentials.ts).
     */
    credentials: {
      list: oc
        .meta(
          requires(
            "clients:read",
            pagedTool({
              name: "clients_credentials_list",
              title: "Remy ID registration credentials",
              description:
                "List registration credentials, newest first: the one client id each may register or update on POST /api/clients, its note, who issued it and when, when it was last used, and whether it is active or revoked. Never returns a credential or its hash. Give `clientId` for one client's credentials.",
            }),
          ),
        )
        .input(RegistrationCredentialListInputSchema)
        .output(RegistrationCredentialListSchema),
      issue: oc
        .meta(requires("clients:write"), audits({ input: "clientId" }))
        .input(IssueRegistrationCredentialInputSchema)
        .output(IssueRegistrationCredentialResultSchema),
      /** Target: the credential's id; the row's words name its client. */
      revoke: oc
        .meta(requires("clients:write"), audits({ input: "credentialId" }))
        .input(RevokeRegistrationCredentialInputSchema)
        .output(RegistrationCredentialSchema),
    },
  },
  users: {
    list: oc
      .meta(
        requires(
          "users:read",
          pagedTool({
            name: "users_list",
            title: "Remy ID users & sessions",
            description:
              "List Remy ID accounts, newest first, with staff flag (ADMIN_EMAILS), active session and app token counts and last activity, plus totals. Optional `search`: an exact Remy ID id, or an email address or its start (any case), listed in address order.",
          }),
        ),
      )
      .input(UserListInputSchema)
      .output(UserListSchema),
    revokeSessions: oc
      .meta(requires("users:revoke"), audits({ input: "userId" }))
      .input(RevokeSessionsInputSchema)
      .output(RevokeSessionsResultSchema),
    /** No sign-in anywhere, sessions and app tokens revoked, apps told; never ADMIN_EMAILS. */
    disable: oc
      .meta(requires("users:disable"), audits({ input: "userId" }))
      .input(UserDisableInputSchema)
      .output(UserDisableResultSchema),
    /** Lets a disabled identity sign in again; apps told. */
    enable: oc
      .meta(requires("users:disable"), audits({ input: "userId" }))
      .input(UserRefInputSchema)
      .output(UserEnableResultSchema),
    /** Deletes a disabled identity (never ADMIN_EMAILS); audit kept, apps told. */
    delete: oc
      .meta(requires("users:delete"), audits({ input: "userId" }))
      .input(UserRefInputSchema)
      .output(UserDeleteResultSchema),
    /**
     * Two Remy IDs of one person: the merged one's sign-in methods move to the kept one, then it is
     * deleted and its apps are told (`identity-merged`); never an ADMIN_EMAILS identity merged away.
     */
    merge: oc
      .meta(requires("users:merge"), audits({ input: "keepUserId" }))
      .input(UserMergeInputSchema)
      .output(UserMergeResultSchema),
    /**
     * Staff (plans/product.md stage 8): ADMIN_EMAILS is the bootstrap list (always staff, never
     * changed here); staff add and remove other staff by address.
     */
    staff: {
      list: oc
        .meta(
          requires(
            "users:read",
            pagedTool({
              name: "users_staff_list",
              title: "Remy ID staff",
              description:
                "List Remy ID's staff: the bootstrap list (ADMIN_EMAILS, always staff, changed only in the Worker's secrets) and a page of the people staff added, in address order, with who added them, when, and whether the address has a Remy ID yet.",
            }),
          ),
        )
        .input(PageInputSchema)
        .output(StaffListSchema),
      /**
       * Adds an address to staff (it need not have a Remy ID yet). An ADMIN_EMAILS address is
       * already staff; a `.test` address and a disabled identity are refused.
       */
      add: oc
        .meta(requires("staff:write"), audits({ input: "email" }))
        .input(StaffChangeInputSchema)
        .output(StaffChangeResultSchema),
      /** Removes an added address from staff; never an ADMIN_EMAILS address, never your own. */
      remove: oc
        .meta(requires("staff:remove"), audits({ input: "email" }))
        .input(StaffChangeInputSchema)
        .output(StaffChangeResultSchema),
    },
  },
  audit: {
    list: oc
      .meta(
        requires(
          "audit:read",
          pagedTool({
            name: "audit_list",
            title: "Remy ID audit log",
            description:
              "List audit events, newest first (sign-ins, OAuth client changes, key lifecycle, revoked grants), with a 24h summary. Filter by category (auth|admin), outcome (success|failure) or `search`: an exact actor email or target (a client id, user email, key id), or the start of an action name (e.g. `auth.` or `client.`).",
          }),
        ),
      )
      .input(AuditListInputSchema)
      .output(AuditListSchema),
    prune: oc
      .meta(requires("audit:prune"), audits({ fixed: "audit_log" }))
      .input(AuditPruneInputSchema)
      .output(AuditPruneResultSchema),
    notices: oc
      .meta(
        requires(
          "audit:read",
          pagedTool({
            name: "audit_notices",
            title: "Remy ID notices to apps",
            description:
              "List the notices Remy ID sent apps about people (account disabled, enabled, deleted, email changed, merged), newest first, with their delivery status (pending, delivered, failed, superseded), attempts and last error, plus counts by status. Filter by status. Notices are retried for 24 hours. Also lists the oldest Sign in with Apple revokes a deletion or disconnect could not finish yet (retried for 24 hours; never the token).",
          }),
        ),
      )
      .input(NoticeListInputSchema)
      .output(NoticeListSchema),
    /** Health checks (src/lib/health-spec.ts): what the health job emails staff about. */
    health: oc
      .meta(
        requires("audit:read", {
          name: "audit_health",
          title: "Remy ID health checks",
          description:
            "Remy ID's health checks over the last 15 minutes: sign-in failure share, failing sign-in code emails, notices to apps waiting, overdue or given up. Each with its value, the threshold that emails staff, and whether it tripped. Counts only, no people.",
        }),
      )
      .input(z.object({}))
      .output(HealthReportSchema),
  },
  keys: {
    list: oc
      .meta(
        requires("keys:read", {
          name: "keys_list",
          title: "Remy ID signing keys",
          description:
            "List JWKS signing key metadata (id, algorithm, created (when it starts signing)/expires, next|active|retiring|expired, and which key currently signs). Never returns private keys.",
        }),
      )
      .input(z.object({}))
      .output(KeyListSchema),
    retire: oc
      .meta(requires("keys:write"), audits({ input: "keyId" }))
      .input(RetireKeyInputSchema)
      .output(KeyListSchema),
    prune: oc
      .meta(requires("keys:prune"), audits({ fixed: "jwks" }))
      .input(z.object({}))
      .output(KeyPruneResultSchema),
    /**
     * A compromised key, now: deleted (out of JWKS on the next request, its tokens stop
     * verifying); revoking the signing key starts a new one at once (src/lib/keys.ts).
     */
    revoke: oc
      .meta(requires("keys:revoke"), audits({ input: "keyId" }))
      .input(RevokeKeyInputSchema)
      .output(KeyListSchema),
  },
};

export type OAuthClient = z.infer<typeof ClientSchema>;
export type ClientList = z.infer<typeof ClientListSchema>;
export type RegisterClientInput = z.infer<typeof RegisterClientInputSchema>;
export type UpdateClientInput = z.infer<typeof UpdateClientInputSchema>;
export type RegisterClientResult = z.infer<typeof RegisterClientResultSchema>;
export type UpdateClientResult = z.infer<typeof UpdateClientResultSchema>;
export type DeleteClientResult = z.infer<typeof DeleteClientResultSchema>;
export type RegistrationCredential = z.infer<typeof RegistrationCredentialSchema>;
export type RegistrationCredentialList = z.infer<typeof RegistrationCredentialListSchema>;
export type IssueRegistrationCredentialResult = z.infer<
  typeof IssueRegistrationCredentialResultSchema
>;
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
export type StaffMember = z.infer<typeof StaffMemberSchema>;
export type StaffList = z.infer<typeof StaffListSchema>;
export type StaffChangeResult = z.infer<typeof StaffChangeResultSchema>;
