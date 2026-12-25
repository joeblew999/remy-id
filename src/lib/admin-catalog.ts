// Single source of truth for every admin capability and the words used to describe it, shared by:
//   - Web:  /admin/* pages (nav labels, page titles, action buttons, status badges)
//   - CLI:  `bun run admin <area> <action>` (cli/admin.ts help, dispatch and [badges])
//   - MCP:  tool names (src/lib/capability-access.ts reads them from the contract)
//   - oRPC: procedure paths (src/contract/*, src/app/routers/*)
// Pure data + tiny helpers only (imported by the browser bundle, the Worker, the CLI and tests).
// Who may call each one (scope, read-only, MCP tool) is NOT kept here: it is the procedure's access
// rule in the contract, read through src/lib/capability-access.ts, so it can't drift.
// tests/admin-alignment.test.ts and tests/unity.test.ts keep this table, the contract, MCP and
// package.json in lockstep: every procedure has exactly one row here or in SELF_CAPABILITIES.
import { removeCommand } from "./setup-checklist";

export const ADMIN_AREAS = [
  {
    id: "setup",
    label: "Setup",
    title: "Setup",
    page: "/admin/setup",
    description: "Required and optional settings, and the step that completes each one.",
  },
  {
    id: "apps",
    label: "Apps",
    title: "Remy apps",
    page: "/admin/apps",
    description:
      "Each Remy app as one item, with its OAuth clients, iPhone bundle ID, Android package and Sign in with Apple. Apps are added, checked and removed as a whole.",
  },
  {
    id: "clients",
    label: "OAuth clients",
    title: "OAuth clients",
    page: "/admin/clients",
    description:
      "Manage the OAuth clients of web apps, mobile apps (PKCE) and service-to-service access.",
  },
  {
    id: "users",
    label: "Users",
    title: "Users and sessions",
    page: "/admin/users",
    description:
      "Remy ID accounts with their sessions and app tokens. Sign a person out everywhere, or disable, delete or merge accounts.",
  },
  {
    id: "audit",
    label: "Audit log",
    title: "Audit log",
    page: "/admin/audit",
    description: "Recent sign-in events, changes made by staff, and notices sent to apps.",
  },
  {
    id: "keys",
    label: "Signing keys",
    title: "Signing keys",
    page: "/admin/keys",
    description:
      "The keys that sign tokens, as published in JWKS. Keys rotate automatically: each new key is published two days before it starts signing. Retire a key with a 25-hour grace period, revoke a compromised key at once, or remove expired keys.",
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
 *   Its scope, whether it only reads and its MCP tool come from the contract
 *   (capabilityAccess() in src/lib/capability-access.ts).
 * - `cli`: the exact command a human types; `args` documents positional args/flags.
 * - `rest`: the legacy REST route other Remy apps' setup scripts call (src/lib/rest-face-spec.ts):
 *   only clients.register has one, `POST /api/clients`; null everywhere else.
 */
export const ADMIN_CAPABILITIES = [
  {
    id: "setup.status",
    area: "setup",
    label: "Setup status",
    rpc: "setup.status",
    cli: "bun run doctor",
    args: "",
    rest: null,
  },
  {
    id: "setup.remove",
    area: "setup",
    label: "Remove",
    rpc: "setup.remove",
    cli: "bun run setup",
    args: "<email-otp|secrets|turnstile|google|apple|mcp|access> -- --remove [--yes] [--keep-vault] [--keep-provider]",
    rest: null,
  },
  {
    id: "setup.restore",
    area: "setup",
    label: "Turn back on",
    rpc: "setup.restore",
    cli: "bun run setup",
    args: "email-otp   (items kept in the secrets store: their wizard, e.g. bun run setup secrets -- --sync)",
    rest: null,
  },
  {
    id: "clients.list",
    area: "clients",
    label: "List clients",
    rpc: "clients.list",
    cli: "bun run admin clients list",
    args: "[--client-id <id>] [--limit <n>] [--cursor <c>] [--all] [--details]",
    rest: null,
  },
  {
    id: "clients.register",
    area: "clients",
    label: "Register client",
    rpc: "clients.register",
    cli: "bun run admin clients register",
    args: "--name <name> [--type web|native|service] [--client-id <id>] [--redirect <uri>]... [--logout-redirect <uri>]... [--scope <scope>]... [--staff-only] [--first-party] [--skip-consent true|false] [--test-sign-in true|false] [--events-uri <url>]",
    rest: "POST /api/clients",
  },
  {
    id: "clients.update",
    area: "clients",
    label: "Update client",
    rpc: "clients.update",
    cli: "bun run admin clients update",
    args: '<clientId> [--name <name>] [--redirect <uri>]... [--logout-redirect <uri>]... [--scope <scope>]... [--skip-consent true|false] [--test-sign-in true|false] [--events-uri <url>|""]',
    rest: null,
  },
  {
    id: "clients.disable",
    area: "clients",
    label: "Disable",
    rpc: "clients.update",
    cli: "bun run admin clients disable",
    args: "<clientId>",
    rest: null,
  },
  {
    id: "clients.enable",
    area: "clients",
    label: "Enable",
    rpc: "clients.update",
    cli: "bun run admin clients enable",
    args: "<clientId>",
    rest: null,
  },
  {
    id: "clients.staff-only",
    area: "clients",
    label: "Staff only",
    rpc: "clients.update",
    cli: "bun run admin clients staff-only",
    args: "<clientId>",
    rest: null,
  },
  {
    id: "clients.open",
    area: "clients",
    label: "Open to all",
    rpc: "clients.update",
    cli: "bun run admin clients open",
    args: "<clientId>",
    rest: null,
  },
  {
    id: "clients.rotate",
    area: "clients",
    label: "Rotate secret",
    rpc: "clients.update",
    cli: "bun run admin clients rotate",
    args: "<clientId>",
    rest: null,
  },
  {
    // D12: disabled clients only; also the MCP write tool clients_delete (destructive).
    id: "clients.delete",
    area: "clients",
    label: "Delete",
    rpc: "clients.delete",
    cli: "bun run admin clients delete",
    args: "<clientId> --yes   (disabled clients only: disable first)",
    rest: null,
  },
  {
    // plans/product.md stage 7: what an app's setup script sends on POST /api/clients instead of
    // BETTER_AUTH_SECRET. Good for one client id; stored hashed; revocable.
    id: "clients.credentials.list",
    area: "clients",
    label: "Registration credentials",
    rpc: "clients.credentials.list",
    cli: "bun run admin clients credentials",
    args: "[--client-id <id>] [--limit <n>] [--cursor <c>] [--all]",
    rest: null,
  },
  {
    id: "clients.credentials.issue",
    area: "clients",
    label: "Issue registration credential",
    rpc: "clients.credentials.issue",
    cli: "bun run admin clients issue-credential",
    args: "<clientId> [--label <note>]",
    rest: null,
  },
  {
    id: "clients.credentials.revoke",
    area: "clients",
    label: "Revoke credential",
    rpc: "clients.credentials.revoke",
    cli: "bun run admin clients revoke-credential",
    args: "<credentialId> --yes",
    rest: null,
  },
  {
    id: "clients.first-party",
    area: "clients",
    label: "Mark as first party",
    rpc: "clients.update",
    cli: "bun run admin clients first-party",
    args: "<clientId>",
    rest: null,
  },
  {
    id: "clients.not-first-party",
    area: "clients",
    label: "Mark as not first party",
    rpc: "clients.update",
    cli: "bun run admin clients not-first-party",
    args: "<clientId>",
    rest: null,
  },
  {
    id: "users.list",
    area: "users",
    label: "List users",
    rpc: "users.list",
    cli: "bun run admin users list",
    args: "[--search <email or its start|userId>] [--limit <n>] [--cursor <c>] [--all]",
    rest: null,
  },
  {
    id: "users.revoke-sessions",
    area: "users",
    label: "Sign out everywhere",
    rpc: "users.revokeSessions",
    cli: "bun run admin users revoke-sessions",
    args: "<userId>",
    rest: null,
  },
  {
    // plans/identity-lifecycle.md: no sign-in anywhere, apps told; never ADMIN_EMAILS.
    id: "users.disable",
    area: "users",
    label: "Disable",
    rpc: "users.disable",
    cli: "bun run admin users disable",
    args: "<email|userId> [--reason <text>] --yes",
    rest: null,
  },
  {
    id: "users.enable",
    area: "users",
    label: "Enable",
    rpc: "users.enable",
    cli: "bun run admin users enable",
    args: "<email|userId>",
    rest: null,
  },
  {
    id: "users.delete",
    area: "users",
    label: "Delete",
    rpc: "users.delete",
    cli: "bun run admin users delete",
    args: "<email|userId> --yes   (disabled users only: disable first)",
    rest: null,
  },
  {
    // plans/mobile-sign-in.md "One person, several sign-in methods": two Remy IDs of one person.
    id: "users.merge",
    area: "users",
    label: "Merge into another account",
    rpc: "users.merge",
    cli: "bun run admin users merge",
    args: "<keep email|userId> <merge email|userId> [--include-disabled] --yes",
    rest: null,
  },
  {
    // plans/product.md stage 8: ADMIN_EMAILS (the bootstrap list) plus the staff added here.
    id: "users.staff.list",
    area: "users",
    label: "List staff",
    rpc: "users.staff.list",
    cli: "bun run admin staff list",
    args: "[--limit <n>] [--cursor <c>] [--all]",
    rest: null,
  },
  {
    id: "users.staff.add",
    area: "users",
    label: "Add staff",
    rpc: "users.staff.add",
    cli: "bun run admin staff add",
    args: "<email>",
    rest: null,
  },
  {
    id: "users.staff.remove",
    area: "users",
    label: "Remove staff",
    rpc: "users.staff.remove",
    cli: "bun run admin staff remove",
    args: "<email> --yes",
    rest: null,
  },
  {
    id: "audit.list",
    area: "audit",
    label: "List events",
    rpc: "audit.list",
    cli: "bun run admin audit list",
    args: "[--category auth|admin] [--outcome success|failure] [--search <actor|target|action start>] [--limit <n>] [--cursor <c>] [--all]",
    rest: null,
  },
  {
    id: "audit.prune",
    area: "audit",
    label: "Delete old entries",
    rpc: "audit.prune",
    cli: "bun run admin audit prune",
    args: "[--days <n>]",
    rest: null,
  },
  {
    // Notices to apps about people (src/lib/security-events.ts): pending, delivered, failed.
    id: "audit.notices",
    area: "audit",
    label: "Notices to apps",
    rpc: "audit.notices",
    cli: "bun run admin audit notices",
    args: "[--status pending|delivered|failed|superseded] [--limit <n>] [--cursor <c>] [--all]",
    rest: null,
  },
  {
    // The health job's checks (src/lib/health-spec.ts): what emails staff when it trips.
    id: "audit.health",
    area: "audit",
    label: "Health checks",
    rpc: "audit.health",
    cli: "bun run admin audit health",
    args: "",
    rest: null,
  },
  {
    id: "keys.list",
    area: "keys",
    label: "List keys",
    rpc: "keys.list",
    cli: "bun run admin keys list",
    args: "",
    rest: null,
  },
  {
    id: "keys.retire",
    area: "keys",
    label: "Retire",
    rpc: "keys.retire",
    cli: "bun run admin keys retire",
    args: "<keyId>",
    rest: null,
  },
  {
    id: "keys.prune",
    area: "keys",
    label: "Remove expired keys",
    rpc: "keys.prune",
    cli: "bun run admin keys prune",
    args: "",
    rest: null,
  },
  {
    // A compromised key: out of JWKS at once; revoking the signer starts a new key (src/lib/keys.ts).
    id: "keys.revoke",
    area: "keys",
    label: "Revoke now",
    rpc: "keys.revoke",
    cli: "bun run admin keys revoke",
    args: "<keyId> --yes",
    rest: null,
  },
  {
    id: "apps.list",
    area: "apps",
    label: "List apps",
    rpc: "apps.list",
    cli: "bun run setup app list",
    args: "",
    rest: null,
  },
  {
    id: "apps.check",
    area: "apps",
    label: "Check",
    rpc: "apps.check",
    cli: "bun run setup app check",
    args: "<appId>",
    rest: null,
  },
  {
    id: "apps.add",
    area: "apps",
    label: "Add app",
    rpc: "apps.add",
    cli: "bun run setup app add",
    args: "<appId> --name <name> [--ios <bundle id> [--no-apple]] [--android <package> [--google-android <client id>]... [--sha1 <fingerprint>]...] [--desktop-loopback] [--client-id <id>] [--events-uri <url>] [--first-party]",
    rest: null,
  },
  {
    id: "apps.update",
    area: "apps",
    label: "Change app",
    rpc: "apps.update",
    cli: "bun run setup app update",
    args: '<appId> [--name <name>] [--ios <bundle id>|--no-ios] [--apple|--no-apple] [--android <package>|--no-android] [--desktop-loopback|--no-desktop] [--events-uri <url>|""] [--first-party|--not-first-party]',
    rest: null,
  },
  {
    // Every client of the app first party (the `staff` claim): apps.update `firstParty`.
    id: "apps.first-party",
    area: "apps",
    label: "Mark as first party",
    rpc: "apps.update",
    cli: "bun run setup app update",
    args: "<appId> --first-party",
    rest: null,
  },
  {
    id: "apps.not-first-party",
    area: "apps",
    label: "Mark as not first party",
    rpc: "apps.update",
    cli: "bun run setup app update",
    args: "<appId> --not-first-party",
    rest: null,
  },
  {
    id: "apps.remove",
    area: "apps",
    label: "Remove app",
    rpc: "apps.remove",
    cli: "bun run setup app remove",
    args: "<appId> [--yes]   (disable its clients first: bun run admin clients disable <clientId>)",
    rest: null,
  },
] as const satisfies ReadonlyArray<{
  id: string;
  area: AdminAreaId;
  label: string;
  rpc: string;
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

/**
 * Areas outside /admin: the signed-in person's own account, and what anyone may ask. Their
 * procedures act on the caller (self scopes) or answer anyone, so they are not admin capabilities.
 */
export const SELF_AREAS = [
  {
    id: "account",
    label: "Your account",
    title: "Your account",
    page: "/account",
    description:
      "Your profile, the Remy apps you can open, the apps you've allowed, and where you're signed in.",
  },
  {
    id: "public",
    label: "Public",
    title: "Public",
    page: "/sign-in",
    description: "Information anyone can request, such as which sign-in methods are available.",
  },
] as const;

export type SelfAreaId = (typeof SELF_AREAS)[number]["id"];

/**
 * Self-service and public capabilities, same columns as ADMIN_CAPABILITIES. `cli` is null where
 * only the Web page offers it (the account procedures need a browser session).
 */
export const SELF_CAPABILITIES = [
  {
    id: "account.me",
    area: "account",
    label: "Current account",
    rpc: "account.me",
    cli: "bun run admin whoami",
    args: "",
    rest: null,
  },
  {
    id: "account.profile.update",
    area: "account",
    label: "Save display name",
    rpc: "account.profile.update",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.set-locale",
    area: "account",
    label: "Save language",
    rpc: "account.setLocale",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.apps",
    area: "account",
    label: "Remy apps",
    rpc: "account.apps",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.grants.list",
    area: "account",
    label: "Connected apps",
    rpc: "account.grants.list",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.grants.revoke",
    area: "account",
    label: "Revoke access",
    rpc: "account.grants.revoke",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.sessions.list",
    area: "account",
    label: "Where you're signed in",
    rpc: "account.sessions.list",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.sessions.revoke",
    area: "account",
    label: "Sign out a device",
    rpc: "account.sessions.revoke",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.sessions.revoke-others",
    area: "account",
    label: "Sign out of all other devices",
    rpc: "account.sessions.revokeOthers",
    cli: null,
    args: "",
    rest: null,
  },
  {
    // plans/mobile-sign-in.md, "One person, several sign-in methods".
    id: "account.methods.list",
    area: "account",
    label: "Sign-in methods",
    rpc: "account.methods.list",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.methods.connect",
    area: "account",
    label: "Connect a sign-in method",
    rpc: "account.methods.connect",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.methods.disconnect",
    area: "account",
    label: "Disconnect a sign-in method",
    rpc: "account.methods.disconnect",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.email.use",
    area: "account",
    label: "Use this email address",
    rpc: "account.email.use",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.email.change.start",
    area: "account",
    label: "Send a code to a new email address",
    rpc: "account.email.change.start",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.email.change.confirm",
    area: "account",
    label: "Change the email address with its code",
    rpc: "account.email.change.confirm",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.passkeys.list",
    area: "account",
    label: "Passkeys",
    rpc: "account.passkeys.list",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.passkeys.rename",
    area: "account",
    label: "Rename a passkey",
    rpc: "account.passkeys.rename",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.passkeys.remove",
    area: "account",
    label: "Remove a passkey",
    rpc: "account.passkeys.remove",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.sign-ins.list",
    area: "account",
    label: "Recent sign-in activity",
    rpc: "account.signIns.list",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.export",
    area: "account",
    label: "Download my data",
    rpc: "account.export",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "account.delete",
    area: "account",
    label: "Delete account",
    rpc: "account.delete",
    cli: null,
    args: "",
    rest: null,
  },
  {
    id: "public.config",
    area: "public",
    label: "Available sign-in methods",
    rpc: "public.config",
    cli: "bun run smoke",
    args: "",
    rest: null,
  },
  {
    // The /docs/try page's issuer and public client (the docs-try setup item registers it).
    id: "public.docs-try",
    area: "public",
    label: "Try sign-in",
    rpc: "public.docsTry",
    cli: null,
    args: "",
    rest: null,
  },
] as const satisfies ReadonlyArray<{
  id: string;
  area: SelfAreaId;
  label: string;
  rpc: string;
  cli: string | null;
  args: string;
  rest: string | null;
}>;

/** Every capability, admin and self-service: each contract procedure has at least one row. */
export const ALL_CAPABILITIES: ReadonlyArray<{
  id: string;
  area: AdminAreaId | SelfAreaId;
  label: string;
  rpc: string;
  cli: string | null;
  args: string;
  rest: string | null;
}> = [...ADMIN_CAPABILITIES, ...SELF_CAPABILITIES];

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
  web: "Web app (confidential, https:// redirects)",
  native: "Mobile app (public, PKCE, reverse-DNS scheme:/path redirects)",
  service: "Service (machine to machine, client credentials, narrow scopes)",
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

/**
 * Badge for a first-party client (plans/product.md stage 7): an app the operator runs itself. Only
 * these get the `staff` claim; clients registered before the flag were marked first party.
 */
export const FIRST_PARTY_LABEL = "First party";

/** What first party means (Web Manage panel and register form, CLI details). */
export const FIRST_PARTY_EFFECT =
  "Its ID tokens and userinfo say whether the person is on this Remy ID's staff list (the staff claim). Mark only apps you run yourself: other apps should not learn who your staff are.";

/** A client's first-party setting in words (Web Manage panel, CLI details). */
export function clientFirstPartyText(client: { firstParty: boolean }): string {
  return client.firstParty
    ? "Yes. Its ID tokens and userinfo carry the staff claim."
    : "No. It never receives the staff claim.";
}

/** Badge for clients with skipConsent (no consent screen). */
export const SKIP_CONSENT_LABEL = "No consent screen";

/** Badge for a client with test sign-in on (N2), Web and CLI. */
export const TEST_SIGN_IN_LABEL = "Test sign-in";

/** What test sign-in does (Web Manage panel and confirm, CLI details). */
export const TEST_SIGN_IN_EFFECT =
  "Test identities (.test addresses, never staff) can sign in to this app with the published test code 424242, without email or Turnstile, on a production Remy ID. Use it for staging and demo apps only. A local Remy ID sends every code to Void's inbox instead.";

/** A client's test sign-in setting in words (Web Manage panel, CLI details). */
export function clientTestSignInText(client: { testSignIn: boolean }): string {
  return client.testSignIn
    ? `On. ${TEST_SIGN_IN_EFFECT}`
    : "Off. Test identities (.test addresses) can't sign in to this app on a production Remy ID.";
}

/**
 * A client's consent setting in words, the same under Manage on /admin/clients and in
 * `bun run admin clients list --details`. New native clients ask (plans/native-apps.md "Consent").
 */
export function clientConsentText(client: { skipConsent: boolean }): string {
  return client.skipConsent
    ? "Skipped (no consent screen)"
    : "Asked once for each set of scopes, on the consent screen";
}

/** Host of an absolute http(s) URI; anything else (a native scheme, a relative path) as written. */
function redirectTarget(uri: string): string {
  try {
    const url = new URL(uri);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.host;
    }
  } catch {
    // Not an absolute URL: show it as written.
  }
  return uri;
}

/**
 * Where a client sends people, in one line (plans/alignment.md D11): the muted host line under each
 * row on /admin/clients and under each client in `bun run admin clients list`.
 * Web → its distinct redirect host(s) · native → its redirect URI(s) · service → its scopes.
 * Empty when there is nothing to show.
 */
export function clientSummary(client: {
  applicationType: ClientType;
  redirectUris: ReadonlyArray<string>;
  clientCredentialsScopes: ReadonlyArray<string>;
}): string {
  if (client.applicationType === "service") {
    return client.clientCredentialsScopes.join(" ");
  }
  const targets =
    client.applicationType === "web"
      ? client.redirectUris.map(redirectTarget)
      : client.redirectUris;
  return [...new Set(targets)].join(", ");
}

/**
 * The MCP connector's own client (REMY_ID_MCP_CLIENT_ID in src/lib/setup-spec.ts; kept equal by
 * tests/admin-decisions.test.ts). Setup owns it: `clients.delete` refuses it and points to
 * `bun run setup mcp -- --remove`, which also clears its copy in the secrets store.
 */
export const MCP_CONNECTOR_CLIENT_ID = "remy-id-mcp";

/** What "Delete" does to a client (Web confirmation, CLI output, MCP tool description; D12). */
export const CLIENT_DELETE_EFFECT =
  "Deletes the OAuth client with its tokens and consents, and revokes its registration credentials. Everyone signed in to that app through Remy ID is signed out of it. This can't be undone. To bring the app back, register it again (or issue a new registration credential for its setup script); it gets a new client secret.";

/**
 * Why `clients.delete` refuses a client, or null when it may be deleted (D12). Only a disabled
 * client can be deleted, and never the MCP connector's client. The Web shows Delete only when this
 * is null; oRPC, CLI and MCP refuse with this exact message.
 */
export function clientDeleteBlocker(client: {
  clientId: string;
  disabled: boolean;
}): string | null {
  if (client.clientId === MCP_CONNECTOR_CLIENT_ID) {
    return `${MCP_CONNECTOR_CLIENT_ID} is the MCP connector's client. To remove it, run \`${removeCommand("mcp") ?? "bun run setup mcp -- --remove"}\`, which also removes its copy in the secrets store.`;
  }
  if (!client.disabled) {
    return `Disable ${client.clientId} before you delete it. Disabling can be undone; deleting can't.`;
  }
  return null;
}

/**
 * Registration credentials (plans/product.md stage 7): the client ids one may be issued for, the
 * note's length, its states, and what it lets an app do (Web, CLI and the docs say the same).
 */
export const REGISTRATION_CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const REGISTRATION_LABEL_MAX = 200;
export const REGISTRATION_CREDENTIAL_STATUSES = ["active", "revoked"] as const;
export type RegistrationCredentialStatus = (typeof REGISTRATION_CREDENTIAL_STATUSES)[number];
export const REGISTRATION_CREDENTIAL_STATUS_LABEL: Record<RegistrationCredentialStatus, string> = {
  active: "Active",
  revoked: "Revoked",
};

/** What a registration credential allows (Web issue form, CLI output). */
export const REGISTRATION_CREDENTIAL_EFFECT =
  "The app's setup script sends it on POST /api/clients (Authorization: Bearer …) to register or update this one client: its name, type, redirect URIs, OIDC scopes and events URL, and to rotate its secret. It can't change the client's consent, staff-only, test sign-in or first-party settings, and it can't touch any other client. It works until it is revoked, or until the client is deleted.";

/** What revoking a registration credential does (Web confirmation, CLI output). */
export const REGISTRATION_REVOKE_EFFECT =
  "The credential stops working at once. The client itself is not changed. Issue a new credential if the app still needs one.";

/** The audit actor for a registration credential, `registration/<credential id>`. */
export function registrationActor(credentialId: string): string {
  return `registration/${credentialId}`;
}

/** Default user scopes for web/native clients (REST, oRPC, Web form and register:client). */
export const DEFAULT_USER_SCOPES = ["openid", "profile", "email", "offline_access"] as const;

/** A key's phase (src/lib/key-schedule.ts): next = published, starts signing later. */
export const KEY_STATUSES = ["next", "active", "retiring", "expired"] as const;
export type KeyStatus = (typeof KEY_STATUSES)[number];
export const KEY_STATUS_LABEL: Record<KeyStatus, string> = {
  next: "Next",
  active: "Active",
  retiring: "Retiring",
  expired: "Expired",
};

/** What "Revoke now" does (Web confirmation, CLI output). */
export const KEY_REVOKE_EFFECT =
  "Deletes the key at once and removes it from JWKS. Every token it signed stops working in every Remy app, so people may have to sign in again. If this is the key that signs, a new key starts signing now. This can't be undone.";

/** Grace period applied when an admin retires a signing key. */
export const KEY_RETIRE_GRACE_HOURS = 25;

/** Badge for the key new tokens are signed with (SigningKey.signing; plans/alignment.md D4). */
export const KEY_SIGNING_LABEL = "Signing";
export const KEY_SIGNING_HINT =
  "This key signs new tokens until it expires. The hourly key job publishes the next key in advance, and that key takes over at that moment.";

/** What "Disable" does to a user (Web confirmation, CLI output; plans/identity-lifecycle.md). */
export const USER_DISABLE_EFFECT =
  "This person can no longer sign in to Remy ID or any Remy app, by email code, Google or Apple. They are signed out everywhere and their app tokens are deleted. Each app they have used is notified and decides what to do. Enable undoes this.";

/** What "Enable" does to a disabled user. */
export const USER_ENABLE_EFFECT =
  "This person can sign in again. Each app they have used is notified; any suspension an app made itself stays in place.";

/** What "Delete" does to a (disabled) user. */
export const USER_DELETE_EFFECT =
  "Deletes this account with its sessions, connected Google and Apple sign-ins, app tokens and consents. This can't be undone. Each app they have used is notified and decides whether to keep or delete its own data. Audit entries are kept. The email address becomes free, and signing in with it again creates a new account. To keep someone out, leave their account disabled instead.";

/** Why `users.delete` refuses a user, or null when an admin may delete them (same as the server). */
export function userDeleteBlockerText(user: {
  email: string;
  isAdmin: boolean;
  disabled: boolean;
}): string | null {
  if (user.isAdmin) {
    return `${user.email} is in ADMIN_EMAILS, so it can't be deleted here. Remove it from ADMIN_EMAILS first.`;
  }
  if (!user.disabled) {
    return `Disable ${user.email} before you delete it. Disabling can be undone; deleting can't.`;
  }
  return null;
}

/** Why `users.disable` refuses a user, or null when they may be disabled (same as the server). */
export function userDisableBlockerText(user: {
  email: string;
  isAdmin: boolean;
  disabled: boolean;
}): string | null {
  if (user.isAdmin) {
    return `${user.email} is in ADMIN_EMAILS, so it can't be disabled (that could lock every administrator out). Remove it from ADMIN_EMAILS first.`;
  }
  if (user.disabled) {
    return `${user.email} is already disabled.`;
  }
  return null;
}

/** What "Merge" does (Web confirmation, CLI output; plans/mobile-sign-in.md). */
export const USER_MERGE_EFFECT =
  "Moves the merged account's Google and Apple sign-ins to the account you keep, signs the merged account out everywhere, deletes its app tokens and consents, then deletes it. This can't be undone. Each app that knew the merged account is told which account it is now, and merges its own data. Audit entries are kept.";

/** Why `users.merge` refuses, or null when staff may merge (same as the server). */
export function userMergeBlockerText(input: {
  same: boolean;
  keep?: { email: string; disabled: boolean };
  merge?: { email: string; disabled: boolean; isAdmin: boolean };
  includeDisabled?: boolean;
}): string | null {
  if (input.same) {
    return "Choose two different accounts: one to keep and one to merge into it.";
  }
  if (input.merge?.isAdmin) {
    return `${input.merge.email} is in ADMIN_EMAILS, and merging would delete it. Keep this account and merge the other one into it, or remove it from ADMIN_EMAILS first.`;
  }
  const disabled = [input.keep, input.merge].flatMap((user) =>
    user?.disabled ? [user.email] : [],
  );
  if (disabled.length > 0 && !input.includeDisabled) {
    return `${disabled.join(" and ")} ${disabled.length === 1 ? "is" : "are"} disabled. Confirm that you want to merge a disabled account (--include-disabled), or enable it first.`;
  }
  return null;
}

/** Badge for a disabled user (Web and CLI). */
export const USER_DISABLED_LABEL = "Disabled";

/**
 * Badge for a test identity (a `.test` address that isn't staff; plans/remy-sport-on-remy-id.md N2),
 * and the hint that says what it means (Web title, CLI legend).
 */
export const TEST_IDENTITY_LABEL = "Test";
export const TEST_IDENTITY_HINT =
  "A .test address. On a production Remy ID it signs in with the published test code, and only to apps with test sign-in turned on.";

/** What "Revoke sessions & app tokens" does (Web confirmation, CLI output; plans/alignment.md D5). */
export const USER_REVOKE_EFFECT =
  "Signs this person out of Remy ID everywhere and deletes the access and refresh tokens their apps hold, so every app must sign them in again. App consents are kept. Access tokens already issued as JWTs stay valid until they expire, within 1 hour.";

export const AUDIT_CATEGORIES = ["auth", "admin"] as const;
export type AuditCategoryWord = (typeof AUDIT_CATEGORIES)[number];
export const AUDIT_CATEGORY_LABEL: Record<AuditCategoryWord, string> = {
  auth: "Sign-in",
  admin: "Staff",
};

export const AUDIT_OUTCOMES = ["success", "failure"] as const;
export type AuditOutcomeWord = (typeof AUDIT_OUTCOMES)[number];
export const AUDIT_OUTCOME_LABEL: Record<AuditOutcomeWord, string> = {
  success: "Success",
  failure: "Failure",
};

/** Shown when an audit event has no actor (e.g. a blocked anonymous OTP request). */
export const AUDIT_NO_ACTOR_LABEL = "Anonymous";

/**
 * How long audit rows are kept (owner decision 2026-12-24: 30 days): the nightly cleanup job
 * (src/lib/retention.ts) and the default of a prune by hand (Web button, CLI flag, oRPC input),
 * which takes any value within the bounds below.
 */
export const AUDIT_RETENTION_DAYS = 30;
export const AUDIT_RETENTION_MIN_DAYS = 1;
export const AUDIT_RETENTION_MAX_DAYS = 3650;

// ---------------------------------------------------------------------------------------------
// Staff (plans/product.md stage 8): ADMIN_EMAILS, the bootstrap list, plus the people staff add in
// /admin/users (src/lib/staff.ts). The words the page, the CLI and the procedures share.
// ---------------------------------------------------------------------------------------------

/** How many people staff may add besides ADMIN_EMAILS (keeps every staff query a small one). */
export const STAFF_ADDED_MAX = 200;

/** What users.staff.add and users.staff.remove did. */
export const STAFF_CHANGE_OUTCOMES = ["added", "already", "removed", "absent"] as const;
export type StaffChangeOutcome = (typeof STAFF_CHANGE_OUTCOMES)[number];

/** What gives Cloudflare Access the staff list again after a change (cli/setup-access.ts). */
export const STAFF_ACCESS_COMMAND = "bun run setup access";

/** What "Add staff" does (Web confirmation, CLI output). */
export const STAFF_ADD_EFFECT =
  "Gives this address every staff permission: Admin, the staff command line and the MCP connector. It works from their next sign-in, and they don't need a Remy ID yet.";

/** What "Remove staff" does (Web confirmation, CLI output). */
export const STAFF_REMOVE_EFFECT =
  "Takes every staff permission away at once: Admin, the command line and the MCP connector refuse this person from their next request. Their Remy ID and their sign-ins to apps stay.";

/** Badge for an ADMIN_EMAILS address on the staff list (Web and CLI), and what it means. */
export const STAFF_BOOTSTRAP_LABEL = "ADMIN_EMAILS";
export const STAFF_BOOTSTRAP_HINT =
  "The bootstrap list, a Worker secret: always staff, and it can't be removed here.";

/** Badge for a staff address that hasn't signed in to Remy ID yet. */
export const STAFF_NO_ACCOUNT_LABEL = "No Remy ID yet";

/** What users.staff.add / users.staff.remove did, in words (Web and CLI). */
export const STAFF_CHANGE_OUTCOME_LABEL: Record<StaffChangeOutcome, string> = {
  added: "Added to staff",
  already: "Already staff",
  removed: "Removed from staff",
  absent: "Not staff added here: nothing to remove",
};

/** How ADMIN_EMAILS, the bootstrap list, is changed: never from the screen. */
export const STAFF_BOOTSTRAP_COMMAND = "bun run setup secrets -- --admin <emails>";

/** Why an ADMIN_EMAILS address can't be removed here (Web, CLI and the procedure). */
export function staffBootstrapRefusal(email: string): string {
  return `${email} is in ADMIN_EMAILS, the bootstrap list, so it is always staff and can't be removed here. To change ADMIN_EMAILS, run \`${STAFF_BOOTSTRAP_COMMAND}\`.`;
}

/**
 * What staff are told after a change when Cloudflare Access is in front of Admin: Access lets in
 * only the emails its staff policy was given, and only a terminal can change that policy (the
 * Worker holds no Cloudflare token; plans/admin-access.md D3).
 */
export function staffAccessNote(command: string): string {
  return `Cloudflare Access lets in only the staff it was given. Run \`${command}\` to give it the new staff list; until then, \`bun run doctor\` reports the difference.`;
}

/** Staff (ADMIN_EMAILS or added in /admin/users) are labelled "Staff" everywhere. */
export const USER_ROLES = ["staff", "user"] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const USER_ROLE_LABEL: Record<UserRole, string> = {
  staff: "Staff",
  user: "User",
};

export function userRole(user: { isAdmin: boolean; staff?: boolean }): UserRole {
  return (user.staff ?? user.isAdmin) ? "staff" : "user";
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
  /** Registration credentials (plans/product.md stage 7). */
  credentialIssued: "client.credential_issued",
  credentialRevoked: "client.credential_revoked",
  userSessionsRevoked: "user.sessions_revoked",
  userDisabled: "user.disabled",
  userEnabled: "user.enabled",
  userDeleted: "user.deleted",
  signInBlocked: "auth.sign_in_blocked",
  noticeDeliveryFailed: "event.delivery_failed",
  grantRevoked: "grant.revoked",
  keysRetired: "keys.retired",
  keysPruned: "keys.pruned",
  keysPublished: "keys.published",
  keysRevoked: "keys.revoked",
  /** The health job emailed staff (src/lib/health.ts). */
  healthAlert: "health.alert",
  /** The alert webhook kept failing and an alert was given up (src/lib/alert-webhook.ts). */
  healthAlertWebhookFailed: "health.alert_webhook_failed",
  auditPruned: "audit.pruned",
  emailOtpDisabled: "setup.email_otp_disabled",
  emailOtpEnabled: "setup.email_otp_enabled",
  appAdded: "app.added",
  appUpdated: "app.updated",
  appRemoved: "app.removed",
  providerRevoked: "provider.revoked",
  providerRevokeFailed: "provider.revoke_failed",
  // Sign-in methods of one person (plans/mobile-sign-in.md, "One person, several sign-in methods").
  methodConnected: "account.method_connected",
  methodConnectFailed: "account.method_connect_failed",
  methodDisconnected: "account.method_disconnected",
  linkConflict: "account.link_conflict",
  emailChanged: "account.email_changed",
  /** A code was asked for to confirm a new address (src/lib/email-change.ts). */
  emailChangeStarted: "account.email_change_started",
  /** Passkeys (src/lib/passkeys.ts). */
  passkeyAdded: "account.passkey_added",
  passkeyRenamed: "account.passkey_renamed",
  passkeyRemoved: "account.passkey_removed",
  userMerged: "user.merged",
  /** A security notice email to the person was given up on (src/lib/account-notices.ts). */
  noticeEmailFailed: "account.notice_email_failed",
  /** Staff added and removed in /admin/users (plans/product.md stage 8, src/lib/staff-admin.ts). */
  staffAdded: "staff.added",
  staffRemoved: "staff.removed",
  /** The command-line sign-in client (setup item `cli`, src/lib/setup-cli.ts). */
  cliClientRegistered: "setup.cli_registered",
  cliClientRemoved: "setup.cli_removed",
} as const;
