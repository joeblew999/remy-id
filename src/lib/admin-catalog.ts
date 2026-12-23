// Single source of truth for every admin capability and the words used to describe it, shared by:
//   - Web:  /admin/* pages (nav labels, page titles, action buttons, status badges)
//   - CLI:  `bun run admin <area> <action>` (cli/admin.ts help, dispatch and [badges])
//   - MCP:  read-only tools plus the write tools in MCP_WRITE_TOOLS (names below must match
//           `mcp.tool({ name })` in src/contract/*)
//   - oRPC: procedure paths (src/contract/admin.ts, src/app/routers/*)
// Pure data + tiny helpers only (imported by the browser bundle, the Worker, the CLI and tests).
// tests/admin-alignment.test.ts keeps this table, the contract, MCP and package.json in lockstep.

export const ADMIN_AREAS = [
  {
    id: "setup",
    label: "Setup guide",
    title: "Setup guide",
    page: "/admin/setup",
    description: "Required and optional configuration, with the exact CLI command to fix each gap.",
  },
  {
    id: "clients",
    label: "OAuth clients",
    title: "OAuth clients",
    page: "/admin/clients",
    description:
      "Manage web apps, native mobile PKCE apps, and narrow machine-to-machine service clients.",
  },
  {
    id: "users",
    label: "Users",
    title: "Users & sessions",
    page: "/admin/users",
    description:
      "Inspect Remy ID accounts, see active browser sessions and app tokens, and sign a user out everywhere in one click.",
  },
  {
    id: "audit",
    label: "Audit log",
    title: "Audit log",
    page: "/admin/audit",
    description:
      "Recent sign-in events, OAuth client changes, key lifecycle actions, and revoked app grants.",
  },
  {
    id: "keys",
    label: "Signing keys",
    title: "Signing keys",
    page: "/admin/keys",
    description:
      "Inspect JWKS key status, retire old keys with a 25-hour grace period, and prune expired entries.",
  },
] as const;

export type AdminAreaId = (typeof ADMIN_AREAS)[number]["id"];
export type AdminPage = (typeof ADMIN_AREAS)[number]["page"];

export function adminArea(id: AdminAreaId) {
  const area = ADMIN_AREAS.find((candidate) => candidate.id === id);
  if (!area) {
    throw new Error(`Unknown admin area: ${id}`);
  }
  return area;
}

/**
 * Every admin capability, one row per user-visible action.
 * - `rpc`: oRPC procedure path (several actions may share one procedure, e.g. clients.update).
 * - `mcp`: MCP tool name; set for read-only capabilities and the few write tools agents may call
 *   (src/lib/mcp-tools.ts MCP_WRITE_TOOL_RULES: admin-only, audited, each with its destructiveHint).
 * - `cli`: the exact command a human types; `args` documents positional args/flags.
 * - `rest`: legacy REST route kept for other Remy apps (null when there is none).
 */
export const ADMIN_CAPABILITIES = [
  {
    id: "setup.status",
    area: "setup",
    label: "Setup status",
    readOnly: true,
    rpc: "setup.status",
    mcp: "setup_status",
    cli: "bun run doctor",
    args: "",
    rest: null,
  },
  {
    id: "setup.remove",
    area: "setup",
    label: "Remove",
    readOnly: false,
    rpc: "setup.remove",
    mcp: "setup_remove",
    cli: "bun run setup",
    args: "<email-otp|secrets|turnstile|google|apple|mcp> -- --remove [--yes] [--keep-vault] [--keep-provider]",
    rest: null,
  },
  {
    id: "setup.restore",
    area: "setup",
    label: "Turn back on",
    readOnly: false,
    rpc: "setup.restore",
    mcp: "setup_restore",
    cli: "bun run setup",
    args: "email-otp   (items kept in NodeWarden: their wizard, e.g. bun run setup secrets -- --sync)",
    rest: null,
  },
  {
    id: "clients.list",
    area: "clients",
    label: "List clients",
    readOnly: true,
    rpc: "clients.list",
    mcp: "clients_list",
    cli: "bun run admin clients list",
    args: "",
    rest: "GET /api/clients",
  },
  {
    id: "clients.register",
    area: "clients",
    label: "Register client",
    readOnly: false,
    rpc: "clients.register",
    mcp: null,
    cli: "bun run admin clients register",
    args: "--name <name> [--type web|native|service] [--client-id <id>] [--redirect <uri>]... [--logout-redirect <uri>]... [--scope <scope>]... [--staff-only]",
    rest: "POST /api/clients",
  },
  {
    id: "clients.update",
    area: "clients",
    label: "Update client",
    readOnly: false,
    rpc: "clients.update",
    mcp: null,
    cli: "bun run admin clients update",
    args: "<clientId> [--name <name>] [--redirect <uri>]... [--logout-redirect <uri>]... [--scope <scope>]... [--skip-consent true|false]",
    rest: "PATCH /api/clients",
  },
  {
    id: "clients.disable",
    area: "clients",
    label: "Disable",
    readOnly: false,
    rpc: "clients.update",
    mcp: null,
    cli: "bun run admin clients disable",
    args: "<clientId>",
    rest: "PATCH /api/clients",
  },
  {
    id: "clients.enable",
    area: "clients",
    label: "Enable",
    readOnly: false,
    rpc: "clients.update",
    mcp: null,
    cli: "bun run admin clients enable",
    args: "<clientId>",
    rest: "PATCH /api/clients",
  },
  {
    id: "clients.staff-only",
    area: "clients",
    label: "Staff only",
    readOnly: false,
    rpc: "clients.update",
    mcp: null,
    cli: "bun run admin clients staff-only",
    args: "<clientId>",
    rest: "PATCH /api/clients",
  },
  {
    id: "clients.open",
    area: "clients",
    label: "Open to all",
    readOnly: false,
    rpc: "clients.update",
    mcp: null,
    cli: "bun run admin clients open",
    args: "<clientId>",
    rest: "PATCH /api/clients",
  },
  {
    id: "clients.rotate",
    area: "clients",
    label: "Rotate secret",
    readOnly: false,
    rpc: "clients.update",
    mcp: null,
    cli: "bun run admin clients rotate",
    args: "<clientId>",
    rest: "PATCH /api/clients",
  },
  {
    id: "users.list",
    area: "users",
    label: "List users",
    readOnly: true,
    rpc: "users.list",
    mcp: "users_list",
    cli: "bun run admin users list",
    args: "[--search <text>] [--limit <n>]",
    rest: "GET /api/users",
  },
  {
    id: "users.revoke-sessions",
    area: "users",
    label: "Revoke sessions & app tokens",
    readOnly: false,
    rpc: "users.revokeSessions",
    mcp: null,
    cli: "bun run admin users revoke-sessions",
    args: "<userId>",
    rest: "POST /api/users",
  },
  {
    id: "audit.list",
    area: "audit",
    label: "List events",
    readOnly: true,
    rpc: "audit.list",
    mcp: "audit_list",
    cli: "bun run admin audit list",
    args: "[--category auth|admin] [--outcome success|failure] [--search <text>] [--limit <n>]",
    rest: "GET /api/audit",
  },
  {
    id: "audit.prune",
    area: "audit",
    label: "Prune",
    readOnly: false,
    rpc: "audit.prune",
    mcp: null,
    cli: "bun run admin audit prune",
    args: "[--days <n>]",
    rest: "POST /api/audit",
  },
  {
    id: "keys.list",
    area: "keys",
    label: "List keys",
    readOnly: true,
    rpc: "keys.list",
    mcp: "keys_list",
    cli: "bun run admin keys list",
    args: "",
    rest: "GET /api/keys",
  },
  {
    id: "keys.retire",
    area: "keys",
    label: "Retire (25h grace)",
    readOnly: false,
    rpc: "keys.retire",
    mcp: null,
    cli: "bun run admin keys retire",
    args: "<keyId>",
    rest: "POST /api/keys",
  },
  {
    id: "keys.prune",
    area: "keys",
    label: "Prune expired",
    readOnly: false,
    rpc: "keys.prune",
    mcp: null,
    cli: "bun run admin keys prune",
    args: "",
    rest: "POST /api/keys",
  },
] as const satisfies ReadonlyArray<{
  id: string;
  area: AdminAreaId;
  label: string;
  readOnly: boolean;
  rpc: string;
  mcp: string | null;
  cli: string;
  args: string;
  rest: string | null;
}>;

export type AdminCapabilityId = (typeof ADMIN_CAPABILITIES)[number]["id"];

export function capability(id: AdminCapabilityId) {
  const found = ADMIN_CAPABILITIES.find((candidate) => candidate.id === id);
  if (!found) {
    throw new Error(`Unknown admin capability: ${id}`);
  }
  return found;
}

/** The capability's action label, e.g. capabilityLabel("clients.rotate") === "Rotate secret". */
export function capabilityLabel(id: AdminCapabilityId): string {
  return capability(id).label;
}

/** Read-only MCP tool names, in catalog order. */
export const ADMIN_MCP_TOOLS: Array<string> = ADMIN_CAPABILITIES.flatMap((c) =>
  c.mcp ? [c.mcp] : [],
);

// ---------------------------------------------------------------------------------------------
// Status words and labels. Each surface shows the label (CLI as [Label] badges, Web as badges);
// the word is the stable machine value in JSON.
// ---------------------------------------------------------------------------------------------

export const CLIENT_TYPES = ["web", "native", "service"] as const;
export type ClientType = (typeof CLIENT_TYPES)[number];

export const CLIENT_TYPE_LABEL: Record<ClientType, string> = {
  web: "Web",
  native: "Native",
  service: "Service",
};

/** Longer description used in the register form and CLI help. */
export const CLIENT_TYPE_HINT: Record<ClientType, string> = {
  web: "Web (confidential, https:// redirects)",
  native: "Native mobile (public PKCE, reverse-DNS scheme:/path)",
  service: "Service (M2M client_credentials, narrow scopes)",
};

export const CLIENT_STATUSES = ["active", "disabled"] as const;
export type ClientStatus = (typeof CLIENT_STATUSES)[number];
export const CLIENT_STATUS_LABEL: Record<ClientStatus, string> = {
  active: "Active",
  disabled: "Disabled",
};

export function clientStatus(client: { disabled: boolean }): ClientStatus {
  return client.disabled ? "disabled" : "active";
}

/** Who may sign in to a client: everyone, or only emails in ADMIN_EMAILS ("staff"). */
export const CLIENT_ACCESS = ["everyone", "staff"] as const;
export type ClientAccess = (typeof CLIENT_ACCESS)[number];
export const CLIENT_ACCESS_LABEL: Record<ClientAccess, string> = {
  everyone: "Open to all",
  staff: "Staff only",
};

export function clientAccess(client: { staffOnly: boolean }): ClientAccess {
  return client.staffOnly ? "staff" : "everyone";
}

/** What saving a client did (register = create, re-sync an existing id, or rotate its secret). */
export const CLIENT_SAVE_OUTCOMES = ["created", "updated", "rotated"] as const;
export type ClientSaveOutcome = (typeof CLIENT_SAVE_OUTCOMES)[number];
export const CLIENT_SAVE_OUTCOME_LABEL: Record<ClientSaveOutcome, string> = {
  created: "Created",
  updated: "Updated",
  rotated: "Rotated",
};

/** Badge for clients with skipConsent (first-party apps skip the consent screen). */
export const FIRST_PARTY_LABEL = "First-party";

/** Default user scopes for web/native clients (REST, oRPC, Web form and register:client). */
export const DEFAULT_USER_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

export const KEY_STATUSES = ["active", "retiring", "expired"] as const;
export type KeyStatus = (typeof KEY_STATUSES)[number];
export const KEY_STATUS_LABEL: Record<KeyStatus, string> = {
  active: "Active",
  retiring: "Retiring",
  expired: "Expired",
};

/** Grace period applied when an admin retires a signing key. */
export const KEY_RETIRE_GRACE_HOURS = 25;

/** Badge for the key new tokens are signed with (SigningKey.signing; plans/alignment.md D4). */
export const KEY_SIGNING_LABEL = "Signing";
export const KEY_SIGNING_HINT =
  "This key keeps signing new tokens until it expires; Remy ID then mints a new signing key automatically.";

/** What "Revoke sessions & app tokens" does (Web confirmation, CLI output; plans/alignment.md D5). */
export const USER_REVOKE_EFFECT =
  "Signs the user out of Remy ID everywhere and deletes the OAuth access and refresh tokens their apps hold, so every app must sign them in again. App consents are kept. JWT access tokens already issued stay valid until they expire (at most 1 hour).";

export const AUDIT_CATEGORIES = ["auth", "admin"] as const;
export type AuditCategoryWord = (typeof AUDIT_CATEGORIES)[number];
export const AUDIT_CATEGORY_LABEL: Record<AuditCategoryWord, string> = {
  auth: "Auth",
  admin: "Admin",
};

export const AUDIT_OUTCOMES = ["success", "failure"] as const;
export type AuditOutcomeWord = (typeof AUDIT_OUTCOMES)[number];
export const AUDIT_OUTCOME_LABEL: Record<AuditOutcomeWord, string> = {
  success: "Success",
  failure: "Failure",
};

/** Shown when an audit event has no actor (e.g. a blocked anonymous OTP request). */
export const AUDIT_NO_ACTOR_LABEL = "anonymous";

/** Default and bounds for audit pruning (Web button, CLI flag, REST and oRPC input). */
export const AUDIT_RETENTION_DAYS = 90;
export const AUDIT_RETENTION_MIN_DAYS = 1;
export const AUDIT_RETENTION_MAX_DAYS = 3650;

/** Default and max page size for list views (users, audit). */
export const LIST_DEFAULT_LIMIT = 100;
export const LIST_MAX_LIMIT = 250;

/** A user whose email is in ADMIN_EMAILS is labelled "Staff" everywhere. */
export const USER_ROLES = ["staff", "user"] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const USER_ROLE_LABEL: Record<UserRole, string> = {
  staff: "Staff",
  user: "User",
};

export function userRole(user: { isAdmin: boolean }): UserRole {
  return user.isAdmin ? "staff" : "user";
}

/**
 * Audit action names written by remy-id. Names are historical (mixed singular/plural namespaces)
 * and stay as-is so existing audit history and filters keep matching.
 */
export const AUDIT_ACTIONS = {
  clientCreated: "client.created",
  clientUpdated: "client.updated",
  clientSecretRotated: "client.secret_rotated",
  clientDisabled: "client.disabled",
  clientEnabled: "client.enabled",
  clientPolicyUpdated: "client.policy_updated",
  clientDeleted: "client.deleted",
  userSessionsRevoked: "user.sessions_revoked",
  grantRevoked: "grant.revoked",
  keysRetired: "keys.retired",
  keysPruned: "keys.pruned",
  auditPruned: "audit.pruned",
  emailOtpDisabled: "setup.email_otp_disabled",
  emailOtpEnabled: "setup.email_otp_enabled",
} as const;
