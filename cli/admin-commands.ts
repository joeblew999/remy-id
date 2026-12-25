// Command table for `bun run admin <area> <action>` (entry point: cli/admin.ts).
// One entry per CLI capability in src/lib/admin-catalog.ts; every command calls the SAME typed oRPC
// procedure the Web admin pages call, and prints the SAME labels/status words as the Web badges.
// No Bun-only imports here so tests/admin-alignment.test.ts can import the table.
import type { ContractRouterClient } from "@orpc/contract";
import type { Contract } from "../src/contract";
import type { AdminUser, OAuthClient, RegistrationCredential } from "../src/contract/admin";
import {
  DELIVERY_RETRY_HOURS,
  DELIVERY_STATUSES,
  DELIVERY_STATUS_LABEL,
  SECURITY_EVENT_LABEL,
} from "../src/lib/security-event-types";
import { PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT, countText, followPages } from "../src/lib/paging";
import type { Page } from "../src/lib/paging";
import type { DeliveryStatus } from "../src/lib/security-event-types";
import {
  AUDIT_CATEGORIES,
  AUDIT_CATEGORY_LABEL,
  AUDIT_NO_ACTOR_LABEL,
  AUDIT_OUTCOMES,
  AUDIT_OUTCOME_LABEL,
  AUDIT_RETENTION_DAYS,
  CLIENT_ACCESS_LABEL,
  CLIENT_DELETE_EFFECT,
  CLIENT_SAVE_OUTCOME_LABEL,
  CLIENT_STATUS_LABEL,
  CLIENT_TYPES,
  CLIENT_TYPE_LABEL,
  FIRST_PARTY_LABEL,
  KEY_RETIRE_GRACE_HOURS,
  KEY_REVOKE_EFFECT,
  KEY_SIGNING_HINT,
  KEY_SIGNING_LABEL,
  KEY_STATUS_LABEL,
  REGISTRATION_CREDENTIAL_EFFECT,
  REGISTRATION_CREDENTIAL_STATUS_LABEL,
  REGISTRATION_REVOKE_EFFECT,
  SKIP_CONSENT_LABEL,
  STAFF_ADD_EFFECT,
  STAFF_BOOTSTRAP_HINT,
  STAFF_BOOTSTRAP_LABEL,
  STAFF_CHANGE_OUTCOME_LABEL,
  STAFF_NO_ACCOUNT_LABEL,
  STAFF_REMOVE_EFFECT,
  TEST_IDENTITY_LABEL,
  TEST_SIGN_IN_LABEL,
  USER_DELETE_EFFECT,
  USER_MERGE_EFFECT,
  USER_DISABLED_LABEL,
  USER_DISABLE_EFFECT,
  USER_ENABLE_EFFECT,
  USER_REVOKE_EFFECT,
  USER_ROLE_LABEL,
  adminArea,
  capability,
  clientAccess,
  clientConsentText,
  clientFirstPartyText,
  clientTestSignInText,
  clientDeleteBlocker,
  clientStatus,
  clientSummary,
  userDeleteBlockerText,
  userMergeBlockerText,
  userDisableBlockerText,
  userRole,
} from "../src/lib/admin-catalog";
import type {
  AdminCapabilityId,
  AuditCategoryWord,
  AuditOutcomeWord,
  ClientType,
} from "../src/lib/admin-catalog";

export type RpcClient = ContractRouterClient<Contract>;

export interface CommandContext {
  rpc: RpcClient;
  /** Positional args after `<area> <action>`. */
  args: Array<string>;
  /** `--flag value` pairs (repeatable flags keep every value) and bare `--flag` switches ("true"). */
  flags: Map<string, Array<string>>;
  json: boolean;
  print: (line: string) => void;
}

export interface AdminCommand {
  capability: AdminCapabilityId;
  run: (ctx: CommandContext) => Promise<void>;
}

class UsageError extends Error {}

export function isUsageError(error: unknown): error is UsageError {
  return typeof error === "object" && error !== null && error.constructor === UsageError;
}

function usage(id: AdminCapabilityId, message?: string): never {
  const cap = capability(id);
  throw new UsageError(
    `${message ? `${message}\n` : ""}Usage: ${cap.cli}${cap.args ? ` ${cap.args}` : ""}`,
  );
}

function flag(ctx: CommandContext, name: string): string | undefined {
  return ctx.flags.get(name)?.at(-1);
}

function flags(ctx: CommandContext, name: string): Array<string> {
  return ctx.flags.get(name) ?? [];
}

function requireArg(ctx: CommandContext, id: AdminCapabilityId, what: string): string {
  const value = ctx.args[0]?.trim();
  if (!value) {
    usage(id, `Missing ${what}.`);
  }
  return value;
}

/** `--limit <n>`: a page of 1..PAGE_MAX_LIMIT items (the most with `--all`, else the default). */
function parseLimit(ctx: CommandContext, id: AdminCapabilityId): number {
  const raw = flag(ctx, "limit");
  if (raw === undefined) {
    return ctx.flags.has("all") ? PAGE_MAX_LIMIT : PAGE_DEFAULT_LIMIT;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > PAGE_MAX_LIMIT) {
    usage(id, `--limit must be a whole number from 1 to ${PAGE_MAX_LIMIT} (got ${raw}).`);
  }
  return n;
}

/**
 * A paged list (src/contract/paging.ts): one page from `--cursor` (the first page without it), or
 * with `--all` every page from there on, following `nextCursor`.
 */
async function readPages<P extends Page<unknown>>(
  ctx: CommandContext,
  id: AdminCapabilityId,
  fetchPage: (page: { cursor: string | undefined; limit: number }) => Promise<P>,
): Promise<P> {
  const limit = parseLimit(ctx, id);
  const cursor = flag(ctx, "cursor");
  if (cursor === "true") {
    usage(id, "--cursor needs the nextCursor of the page before.");
  }
  return ctx.flags.has("all")
    ? followPages((next) => fetchPage({ cursor: next, limit }), cursor)
    : fetchPage({ cursor, limit });
}

/** After a page that isn't the last: how to get the next one. */
function printMore(ctx: CommandContext, id: AdminCapabilityId, nextCursor: string | null) {
  if (nextCursor) {
    ctx.print(`More: ${capability(id).cli} --cursor ${nextCursor} (or --all for every page)`);
  }
}

function parseBool(raw: string | undefined, id: AdminCapabilityId, name: string) {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "true" || raw === "false") {
    return raw === "true";
  }
  return usage(id, `--${name} must be true or false (got ${raw}).`);
}

function badge(label: string): string {
  return `[${label}]`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** "50 of 412 shown" when the page is a slice of the matches (same numbers as the Web). */
function shown(count: number, matched: number): string {
  return count < matched ? `${count} of ${countText(matched)} shown` : `${count} shown`;
}

/** Same formatting as the Web admin pages (local time, medium date + short time). */
function when(ms: number | null): string {
  if (!ms) {
    return "—";
  }
  const date = new Date(ms);
  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function printJson(ctx: CommandContext, value: unknown) {
  ctx.print(JSON.stringify(value, null, 2));
}

function heading(ctx: CommandContext, areaId: Parameters<typeof adminArea>[0], suffix: string) {
  const area = adminArea(areaId);
  ctx.print(`${area.title} · ${suffix}`);
}

/** The client's row as on /admin/clients: badges, name and id, then where it sends people (D11). */
function printClientRow(ctx: CommandContext, client: OAuthClient) {
  const badges = [
    badge(CLIENT_STATUS_LABEL[clientStatus(client)]),
    badge(CLIENT_TYPE_LABEL[client.applicationType]),
    ...(client.applicationType === "service"
      ? []
      : [badge(CLIENT_ACCESS_LABEL[clientAccess(client)])]),
    ...(client.firstParty ? [badge(FIRST_PARTY_LABEL)] : []),
    ...(client.skipConsent && client.applicationType !== "service"
      ? [badge(SKIP_CONSENT_LABEL)]
      : []),
    ...(client.testSignIn ? [badge(TEST_SIGN_IN_LABEL)] : []),
  ];
  ctx.print(`  ${badges.join(" ")} ${client.name}  (${client.clientId})`);
  const summary = clientSummary(client);
  if (summary) {
    ctx.print(`      ${summary}`);
  }
}

/** The row plus what the Web shows under Manage (full redirect/logout URIs and scopes). */
function printClient(ctx: CommandContext, client: OAuthClient) {
  printClientRow(ctx, client);
  if (client.applicationType === "service") {
    ctx.print(`      Service scopes: ${client.clientCredentialsScopes.join(" ") || "—"}`);
    return;
  }
  ctx.print(`      Redirect URIs:  ${client.redirectUris.join(", ") || "—"}`);
  ctx.print(`      Logout URIs:    ${client.postLogoutRedirectUris.join(", ") || "—"}`);
  ctx.print(`      Scopes:         ${client.scopes.join(" ") || "—"}`);
  ctx.print(`      Consent:        ${clientConsentText(client)}`);
  ctx.print(`      Test sign-in:   ${clientTestSignInText(client)}`);
  ctx.print(`      First party:    ${clientFirstPartyText(client)}`);
  ctx.print(`      Events URL:     ${client.eventsUri ?? "—"}`);
}

function printSecret(ctx: CommandContext, clientId: string, secret: string | null) {
  if (!secret) {
    return;
  }
  ctx.print(`  Client secret for ${clientId} (shown once — store it in your secrets store now):`);
  ctx.print(`  ${secret}`);
}

async function findClient(ctx: CommandContext, clientId: string): Promise<OAuthClient | null> {
  const { items } = await ctx.rpc.clients.list({ clientId });
  return items[0] ?? null;
}

/** One registration credential, as on /admin/clients: status, id, client, note, dates. */
function printCredential(ctx: CommandContext, credential: RegistrationCredential) {
  const label = credential.label ? `  "${credential.label}"` : "";
  ctx.print(
    `  ${badge(REGISTRATION_CREDENTIAL_STATUS_LABEL[credential.status])} ${credential.id}  for ${credential.clientId}${label}`,
  );
  const revoked = credential.revokedAt
    ? ` · revoked ${when(credential.revokedAt)}${credential.revokedBy ? ` by ${credential.revokedBy}` : ""}`
    : "";
  ctx.print(
    `      issued ${when(credential.createdAt)}${credential.createdBy ? ` by ${credential.createdBy}` : ""} · last used ${when(credential.lastUsedAt)}${revoked}`,
  );
}

/** clients.update with a fixed patch (disable/enable/staff-only/open/rotate/first party). */
function clientToggle(
  id: AdminCapabilityId,
  patch: { disabled?: boolean; staffOnly?: boolean; rotate?: boolean; firstParty?: boolean },
): AdminCommand {
  return {
    capability: id,
    run: async (ctx) => {
      const clientId = requireArg(ctx, id, "<clientId>");
      const result = await ctx.rpc.clients.update({ clientId, ...patch });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(`ok   ${capability(id).label}: ${result.client.name}`);
      printClient(ctx, result.client);
      printSecret(ctx, result.client.clientId, result.clientSecret);
    },
  };
}

/** A user by email (case-insensitive) or id, from users.list (same rows the Web shows). */
async function findUser(ctx: CommandContext, id: AdminCapabilityId): Promise<AdminUser> {
  return lookUpUser(ctx, requireArg(ctx, id, "<email|userId>"));
}

/** One user by email or id (exact match), through users.list (its search: email start or id). */
async function lookUpUser(ctx: CommandContext, ref: string): Promise<AdminUser> {
  const { items: users } = await ctx.rpc.users.list({ search: ref, limit: PAGE_MAX_LIMIT });
  const match = ref.includes("@")
    ? users.find((u) => u.email.toLowerCase() === ref.toLowerCase())
    : users.find((u) => u.id === ref);
  if (!match) {
    throw new UsageError(`No user ${ref.includes("@") ? "with email" : "with id"} ${ref}.`);
  }
  return match;
}

/** "told 1 app (Remy Sport); not told (no events URL): Remy Docs" after a lifecycle change. */
function appsTold(result: {
  notified: Array<{ name: string }>;
  noEventsUri: Array<{ name: string }>;
}): string {
  const told =
    result.notified.length > 0
      ? `Told ${plural(result.notified.length, "app")} (${result.notified.map((a) => a.name).join(", ")}).`
      : "No app had to be told.";
  const missing =
    result.noEventsUri.length > 0
      ? ` Not told (no events URL): ${result.noEventsUri.map((a) => a.name).join(", ")}.`
      : "";
  return `${told}${missing}`;
}

function isDeliveryStatus(value: string): value is DeliveryStatus {
  return DELIVERY_STATUSES.some((status) => status === value);
}

function isClientType(value: string): value is ClientType {
  return CLIENT_TYPES.some((type) => type === value);
}

function isAuditCategory(value: string): value is AuditCategoryWord {
  return AUDIT_CATEGORIES.some((word) => word === value);
}

function isAuditOutcome(value: string): value is AuditOutcomeWord {
  return AUDIT_OUTCOMES.some((word) => word === value);
}

export const ADMIN_CLI_ACTIONS: Record<string, AdminCommand> = {
  "clients list": {
    capability: "clients.list",
    run: async (ctx) => {
      const id = "clients.list";
      const clientId = flag(ctx, "client-id")?.trim() || undefined;
      const data = await readPages(ctx, id, (page) => ctx.rpc.clients.list({ ...page, clientId }));
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      const { summary } = data;
      heading(
        ctx,
        "clients",
        `${countText(summary.registered)} registered${summary.disabled ? ` · ${CLIENT_STATUS_LABEL.disabled} ${countText(summary.disabled)}` : ""} · ${data.items.length} shown`,
      );
      // One row per client, like the Web list; --details adds what the Web shows under Manage.
      const details = ctx.flags.has("details");
      for (const client of data.items) {
        if (details) {
          printClient(ctx, client);
        } else {
          printClientRow(ctx, client);
        }
      }
      printMore(ctx, id, data.nextCursor);
    },
  },
  "clients register": {
    capability: "clients.register",
    run: async (ctx) => {
      const id = "clients.register";
      const name = flag(ctx, "name")?.trim();
      if (!name) {
        usage(id, "Missing --name.");
      }
      const type = flag(ctx, "type") ?? "web";
      if (!isClientType(type)) {
        usage(id, `--type must be one of ${CLIENT_TYPES.join(", ")} (got ${type}).`);
      }
      const clientId = flag(ctx, "client-id")?.trim();
      // Register only creates. (A re-register on the server keeps the stored policy — D2 — but field
      // edits belong to `clients update` and policy to `clients staff-only|open`.)
      if (clientId && (await findClient(ctx, clientId))) {
        usage(
          id,
          `Client ${clientId} already exists. Use \`${capability("clients.update").cli} ${clientId}\` or \`${capability("clients.rotate").cli} ${clientId}\`.`,
        );
      }
      const scopes = flags(ctx, "scope");
      const logout = flags(ctx, "logout-redirect");
      const result = await ctx.rpc.clients.register({
        clientId,
        name,
        applicationType: type,
        eventsUri: flag(ctx, "events-uri"),
        ...(type === "service"
          ? { clientCredentialsScopes: scopes }
          : {
              redirectUris: flags(ctx, "redirect"),
              postLogoutRedirectUris: logout.length > 0 ? logout : undefined,
              scopes: scopes.length > 0 ? scopes : undefined,
              staffOnly: ctx.flags.has("staff-only"),
              // Omitted: off, so the app never gets the staff claim (plans/product.md stage 7).
              firstParty: ctx.flags.has("first-party"),
              // Omitted: web skips consent, native asks (REGISTER_CLIENT_DEFAULTS).
              skipConsent: parseBool(flag(ctx, "skip-consent"), id, "skip-consent"),
              // Omitted: off (plans/remy-sport-on-remy-id.md N2).
              testSignIn: parseBool(flag(ctx, "test-sign-in"), id, "test-sign-in"),
            }),
      });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(`ok   ${badge(CLIENT_SAVE_OUTCOME_LABEL[result.outcome])} ${result.clientId}`);
      printSecret(ctx, result.clientId, result.clientSecret);
    },
  },
  "clients update": {
    capability: "clients.update",
    run: async (ctx) => {
      const id = "clients.update";
      const clientId = requireArg(ctx, id, "<clientId>");
      const existing = await findClient(ctx, clientId);
      if (!existing) {
        throw new UsageError(`Client not found: ${clientId}`);
      }
      const redirects = flags(ctx, "redirect");
      const logout = flags(ctx, "logout-redirect");
      const scopes = flags(ctx, "scope");
      const service = existing.applicationType === "service";
      const result = await ctx.rpc.clients.update({
        clientId,
        name: flag(ctx, "name"),
        skipConsent: parseBool(flag(ctx, "skip-consent"), id, "skip-consent"),
        testSignIn: parseBool(flag(ctx, "test-sign-in"), id, "test-sign-in"),
        redirectUris: redirects.length > 0 ? redirects : undefined,
        postLogoutRedirectUris: logout.length > 0 ? logout : undefined,
        // `--events-uri ""` removes it.
        eventsUri: flag(ctx, "events-uri"),
        ...(scopes.length === 0
          ? null
          : service
            ? { clientCredentialsScopes: scopes }
            : { scopes }),
      });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(`ok   ${capability(id).label}: ${result.client.name}`);
      printClient(ctx, result.client);
    },
  },
  "clients disable": clientToggle("clients.disable", { disabled: true }),
  "clients enable": clientToggle("clients.enable", { disabled: false }),
  "clients staff-only": clientToggle("clients.staff-only", { staffOnly: true }),
  "clients open": clientToggle("clients.open", { staffOnly: false }),
  "clients rotate": clientToggle("clients.rotate", { rotate: true }),
  "clients first-party": clientToggle("clients.first-party", { firstParty: true }),
  "clients not-first-party": clientToggle("clients.not-first-party", { firstParty: false }),
  "clients credentials": {
    capability: "clients.credentials.list",
    run: async (ctx) => {
      const id = "clients.credentials.list";
      const clientId = flag(ctx, "client-id")?.trim() || undefined;
      const data = await readPages(ctx, id, (page) =>
        ctx.rpc.clients.credentials.list({ ...page, clientId }),
      );
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      heading(
        ctx,
        "clients",
        `${capability(id).label}${clientId ? ` for ${clientId}` : ""} · ${data.items.length} shown`,
      );
      for (const credential of data.items) {
        printCredential(ctx, credential);
      }
      printMore(ctx, id, data.nextCursor);
    },
  },
  "clients issue-credential": {
    capability: "clients.credentials.issue",
    run: async (ctx) => {
      const id = "clients.credentials.issue";
      const clientId = requireArg(ctx, id, "<clientId>");
      const label = flag(ctx, "label");
      if (label === "true") {
        usage(id, '--label needs a note, for example --label "Remy Notes setup script".');
      }
      const result = await ctx.rpc.clients.credentials.issue({ clientId, label });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(`ok   ${capability(id).label}: ${result.credential.id} for ${clientId}`);
      ctx.print(
        `  Registration credential for ${clientId} (shown once — give it to the app's setup script now):`,
      );
      ctx.print(`  ${result.token}`);
      ctx.print(`     ${REGISTRATION_CREDENTIAL_EFFECT}`);
    },
  },
  "clients revoke-credential": {
    capability: "clients.credentials.revoke",
    run: async (ctx) => {
      const id = "clients.credentials.revoke";
      const cap = capability(id);
      const credentialId = requireArg(ctx, id, "<credentialId>");
      if (!ctx.flags.has("yes")) {
        throw new UsageError(
          `Not revoked: ${credentialId}.\n${REGISTRATION_REVOKE_EFFECT}\nTo revoke it: ${cap.cli} ${credentialId} --yes`,
        );
      }
      const result = await ctx.rpc.clients.credentials.revoke({ credentialId });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(`ok   ${cap.label}: ${result.id} for ${result.clientId}`);
      printCredential(ctx, result);
    },
  },
  "clients delete": {
    capability: "clients.delete",
    run: async (ctx) => {
      const id = "clients.delete";
      const cap = capability(id);
      const clientId = requireArg(ctx, id, "<clientId>");
      const existing = await findClient(ctx, clientId);
      if (!existing) {
        throw new UsageError(`Client not found: ${clientId}`);
      }
      // Same refusals as the server (and the Web, which shows Delete only for disabled clients).
      // A client setup owns (remy-id-mcp) is refused whatever its state, with no disable hint.
      const ownedElsewhere = clientDeleteBlocker({ clientId, disabled: true });
      if (ownedElsewhere) {
        throw new UsageError(ownedElsewhere);
      }
      const blocker = clientDeleteBlocker(existing);
      if (blocker) {
        throw new UsageError(`${blocker}\nRun: ${capability("clients.disable").cli} ${clientId}`);
      }
      if (!ctx.flags.has("yes")) {
        throw new UsageError(
          `Not deleted: ${existing.name} (${clientId}).\n${CLIENT_DELETE_EFFECT}\nTo delete it: ${cap.cli} ${clientId} --yes`,
        );
      }
      const result = await ctx.rpc.clients.delete({ clientId });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(
        `ok   ${cap.label}: ${result.name} (${result.clientId}) — removed ${plural(result.accessTokens, "access token")}, ${plural(result.refreshTokens, "refresh token")} and ${plural(result.consents, "consent")}.`,
      );
      ctx.print(`     ${CLIENT_DELETE_EFFECT}`);
    },
  },
  "users list": {
    capability: "users.list",
    run: async (ctx) => {
      const search = flag(ctx, "search");
      const data = await readPages(ctx, "users.list", (page) =>
        ctx.rpc.users.list({ ...page, search }),
      );
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      const { summary } = data;
      heading(
        ctx,
        "users",
        `Users ${countText(summary.totalUsers)} · ${USER_ROLE_LABEL.staff} ${summary.adminUsers} · Active sessions ${countText(summary.activeSessions)}${summary.disabledUsers ? ` · ${USER_DISABLED_LABEL} ${countText(summary.disabledUsers)}` : ""} · ${shown(data.items.length, data.matched)}`,
      );
      for (const user of data.items) {
        const role = userRole(user);
        const tags = [
          ...(role === "staff" ? [badge(USER_ROLE_LABEL.staff)] : []),
          ...(user.disabled ? [badge(USER_DISABLED_LABEL)] : []),
          ...(user.testIdentity ? [badge(TEST_IDENTITY_LABEL)] : []),
          badge(plural(user.activeSessions, "session")),
          ...(user.appTokens > 0 ? [badge(plural(user.appTokens, "app token"))] : []),
        ];
        ctx.print(`  ${tags.join(" ")} ${user.email}  (${user.id})`);
        ctx.print(
          `      Name: ${user.name} · Last active: ${when(user.lastSessionAt)} · Joined: ${when(user.createdAt)}`,
        );
        if (user.lastSessionPlace) {
          ctx.print(`      Signed in from: ${user.lastSessionPlace}`);
        }
      }
      printMore(ctx, "users.list", data.nextCursor);
    },
  },
  "staff list": {
    capability: "users.staff.list",
    run: async (ctx) => {
      const id = "users.staff.list";
      const data = await readPages(ctx, id, (page) => ctx.rpc.users.staff.list(page));
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      heading(
        ctx,
        "users",
        `${USER_ROLE_LABEL.staff}: ${plural(data.bootstrap.length, "address")} in ${STAFF_BOOTSTRAP_LABEL} · ${data.added} added here`,
      );
      for (const member of data.bootstrap) {
        const tags = [
          badge(STAFF_BOOTSTRAP_LABEL),
          ...(member.hasAccount ? [] : [badge(STAFF_NO_ACCOUNT_LABEL)]),
        ];
        ctx.print(`  ${tags.join(" ")} ${member.email}`);
      }
      for (const member of data.items) {
        const tags = member.hasAccount ? [] : [badge(STAFF_NO_ACCOUNT_LABEL)];
        ctx.print(`  ${[...tags, member.email].join(" ")}`);
        ctx.print(`      Added ${when(member.addedAt)} by ${member.addedBy}`);
      }
      ctx.print(`  ${STAFF_BOOTSTRAP_LABEL}: ${STAFF_BOOTSTRAP_HINT}`);
      printMore(ctx, id, data.nextCursor);
      if (data.accessNote) {
        ctx.print(`note ${data.accessNote}`);
      }
    },
  },
  "staff add": {
    capability: "users.staff.add",
    run: async (ctx) => {
      const id = "users.staff.add";
      const email = requireArg(ctx, id, "<email>");
      const result = await ctx.rpc.users.staff.add({ email });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(`ok   ${STAFF_CHANGE_OUTCOME_LABEL[result.outcome]}: ${result.email}`);
      if (result.outcome === "added") {
        ctx.print(`     ${STAFF_ADD_EFFECT}`);
      }
      if (result.accessNote) {
        ctx.print(`note ${result.accessNote}`);
      }
    },
  },
  "staff remove": {
    capability: "users.staff.remove",
    run: async (ctx) => {
      const id = "users.staff.remove";
      const cap = capability(id);
      const email = requireArg(ctx, id, "<email>");
      if (!ctx.flags.has("yes")) {
        throw new UsageError(
          `Not removed: ${email}.\n${STAFF_REMOVE_EFFECT}\nTo remove: ${cap.cli} ${email} --yes`,
        );
      }
      const result = await ctx.rpc.users.staff.remove({ email });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(`ok   ${STAFF_CHANGE_OUTCOME_LABEL[result.outcome]}: ${result.email}`);
      if (result.accessNote) {
        ctx.print(`note ${result.accessNote}`);
      }
    },
  },
  "users revoke-sessions": {
    capability: "users.revoke-sessions",
    run: async (ctx) => {
      const id = "users.revoke-sessions";
      let userId = requireArg(ctx, id, "<userId> (or email)");
      if (userId.includes("@")) {
        const email = userId.toLowerCase();
        const { items: users } = await ctx.rpc.users.list({
          search: email,
          limit: PAGE_MAX_LIMIT,
        });
        const match = users.find((u) => u.email.toLowerCase() === email);
        if (!match) {
          throw new UsageError(`No user with email ${email}.`);
        }
        userId = match.id;
      }
      const result = await ctx.rpc.users.revokeSessions({ userId });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(
        `ok   ${capability(id).label}: ${result.userId} — removed ${plural(result.sessions, "session")}, ${plural(result.accessTokens, "access token")} and ${plural(result.refreshTokens, "refresh token")}.`,
      );
      ctx.print(`     ${USER_REVOKE_EFFECT}`);
    },
  },
  "users disable": {
    capability: "users.disable",
    run: async (ctx) => {
      const id = "users.disable";
      const cap = capability(id);
      const user = await findUser(ctx, id);
      // Same refusals as the server (and the Web, which shows Disable only when allowed).
      const blocker = userDisableBlockerText({ ...user, disabled: user.disabled ?? false });
      if (blocker) {
        throw new UsageError(blocker);
      }
      if (!ctx.flags.has("yes")) {
        throw new UsageError(
          `Not disabled: ${user.email}.\n${USER_DISABLE_EFFECT}\nTo disable: ${cap.cli} ${user.email} --yes`,
        );
      }
      const result = await ctx.rpc.users.disable({ userId: user.id, reason: flag(ctx, "reason") });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(
        `ok   ${cap.label}: ${result.email} — removed ${plural(result.sessions, "session")}, ${plural(result.accessTokens, "access token")} and ${plural(result.refreshTokens, "refresh token")}.`,
      );
      ctx.print(`     ${appsTold(result)}`);
    },
  },
  "users enable": {
    capability: "users.enable",
    run: async (ctx) => {
      const id = "users.enable";
      const user = await findUser(ctx, id);
      const result = await ctx.rpc.users.enable({ userId: user.id });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(`ok   ${capability(id).label}: ${result.email}. ${USER_ENABLE_EFFECT}`);
      ctx.print(`     ${appsTold(result)}`);
    },
  },
  "users delete": {
    capability: "users.delete",
    run: async (ctx) => {
      const id = "users.delete";
      const cap = capability(id);
      const user = await findUser(ctx, id);
      const blocker = userDeleteBlockerText({ ...user, disabled: user.disabled ?? false });
      if (blocker) {
        throw new UsageError(
          user.isAdmin || user.disabled
            ? blocker
            : `${blocker}\nRun: ${capability("users.disable").cli} ${user.email} --yes`,
        );
      }
      if (!ctx.flags.has("yes")) {
        throw new UsageError(
          `Not deleted: ${user.email}.\n${USER_DELETE_EFFECT}\nTo delete: ${cap.cli} ${user.email} --yes`,
        );
      }
      const result = await ctx.rpc.users.delete({ userId: user.id });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(
        `ok   ${cap.label}: ${result.email} (${result.userId}) — removed ${plural(result.sessions, "session")}, ${plural(result.accounts, "linked sign-in")}, ${plural(result.accessTokens, "access token")}, ${plural(result.refreshTokens, "refresh token")} and ${plural(result.consents, "consent")}.`,
      );
      for (const provider of result.providers) {
        ctx.print(
          provider.ok
            ? `     Revoked ${provider.label} sign-in.`
            : `     Could not revoke ${provider.label} sign-in: ${provider.error ?? "unknown error"}`,
        );
      }
      ctx.print(`     ${appsTold(result)}`);
    },
  },
  "users merge": {
    capability: "users.merge",
    run: async (ctx) => {
      const id = "users.merge";
      const cap = capability(id);
      const keepRef = ctx.args[0]?.trim();
      const mergeRef = ctx.args[1]?.trim();
      if (!keepRef || !mergeRef) {
        usage(id, "Missing <keep email|userId> and <merge email|userId>.");
      }
      const keep = await lookUpUser(ctx, keepRef);
      const merge = await lookUpUser(ctx, mergeRef);
      const includeDisabled = ctx.flags.has("include-disabled");
      const blocker = userMergeBlockerText({
        same: keep.id === merge.id,
        keep: { email: keep.email, disabled: keep.disabled ?? false },
        merge: { email: merge.email, disabled: merge.disabled ?? false, isAdmin: merge.isAdmin },
        includeDisabled,
      });
      if (blocker) {
        throw new UsageError(blocker);
      }
      if (!ctx.flags.has("yes")) {
        throw new UsageError(
          `Not merged: ${merge.email} (${merge.id}) into ${keep.email} (${keep.id}).\n${USER_MERGE_EFFECT}\nTo merge: ${cap.cli} ${keep.email} ${merge.email}${includeDisabled ? " --include-disabled" : ""} --yes`,
        );
      }
      const result = await ctx.rpc.users.merge({
        keepUserId: keep.id,
        mergeUserId: merge.id,
        ...(includeDisabled ? { includeDisabled: true } : null),
      });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(
        `ok   Merged ${result.merged.email} (${result.merged.userId}) into ${result.kept.email} (${result.kept.userId}) — moved ${plural(result.links, "sign-in link")} and ${plural(result.apps, "registered app")}; removed ${plural(result.sessions, "session")}, ${plural(result.accessTokens, "access token")}, ${plural(result.refreshTokens, "refresh token")} and ${plural(result.consents, "consent")}.`,
      );
      ctx.print(`     ${appsTold(result)}`);
    },
  },
  "audit list": {
    capability: "audit.list",
    run: async (ctx) => {
      const id = "audit.list";
      const category = flag(ctx, "category");
      const outcome = flag(ctx, "outcome");
      if (category !== undefined && !isAuditCategory(category)) {
        usage(id, `--category must be one of ${AUDIT_CATEGORIES.join(", ")}.`);
      }
      if (outcome !== undefined && !isAuditOutcome(outcome)) {
        usage(id, `--outcome must be one of ${AUDIT_OUTCOMES.join(", ")}.`);
      }
      const search = flag(ctx, "search");
      const data = await readPages(ctx, id, (page) =>
        ctx.rpc.audit.list({ ...page, category, outcome, search }),
      );
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      const s = data.summary24h;
      heading(
        ctx,
        "audit",
        `24h total ${countText(s.total)} · ${AUDIT_OUTCOME_LABEL.success} ${countText(s.succeeded)} · ${AUDIT_OUTCOME_LABEL.failure} ${countText(s.failed)} · ${AUDIT_CATEGORY_LABEL.admin} ${countText(s.admin)} · ${shown(data.items.length, data.matched)}`,
      );
      for (const ev of data.items) {
        const where = [ev.ip, ev.country].filter(Boolean).join(" · ");
        ctx.print(
          `  ${when(ev.createdAt)} ${badge(AUDIT_OUTCOME_LABEL[ev.outcome])} ${badge(AUDIT_CATEGORY_LABEL[ev.category])} ${ev.action}${ev.target ? ` ${ev.target}` : ""}${where ? ` (${where})` : ""}`,
        );
        ctx.print(
          `      ${ev.actorEmail ?? AUDIT_NO_ACTOR_LABEL}${ev.detail ? ` · ${ev.detail}` : ""}`,
        );
      }
      printMore(ctx, id, data.nextCursor);
    },
  },
  "audit prune": {
    capability: "audit.prune",
    run: async (ctx) => {
      const raw = flag(ctx, "days");
      const days = raw === undefined ? AUDIT_RETENTION_DAYS : Number(raw);
      if (!Number.isInteger(days)) {
        usage("audit.prune", `--days must be an integer (got ${raw}).`);
      }
      const result = await ctx.rpc.audit.prune({ days });
      if (ctx.json) {
        printJson(ctx, result);
        return;
      }
      ctx.print(`ok   Pruned ${result.deleted} audit events older than ${result.days} days.`);
    },
  },
  "audit notices": {
    capability: "audit.notices",
    run: async (ctx) => {
      const id = "audit.notices";
      const status = flag(ctx, "status");
      if (status !== undefined && !isDeliveryStatus(status)) {
        usage(id, `--status must be one of ${DELIVERY_STATUSES.join(", ")}.`);
      }
      const data = await readPages(ctx, id, (page) => ctx.rpc.audit.notices({ ...page, status }));
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      const counts = DELIVERY_STATUSES.map(
        (s) => `${DELIVERY_STATUS_LABEL[s]} ${countText(data.summary[s])}`,
      ).join(" · ");
      heading(
        ctx,
        "audit",
        `${capability(id).label}: ${counts} · ${shown(data.items.length, data.matched)}`,
      );
      for (const notice of data.items) {
        ctx.print(
          `  ${when(notice.createdAt)} ${badge(DELIVERY_STATUS_LABEL[notice.status])} ${badge(SECURITY_EVENT_LABEL[notice.event])} ${notice.email ?? notice.subject} → ${notice.appName} (${notice.clientId})`,
        );
        const tries = `${plural(notice.attempts, "attempt")}`;
        const next = notice.nextAttemptAt ? ` · next try ${when(notice.nextAttemptAt)}` : "";
        const last = notice.lastError
          ? ` · last error: ${notice.lastError}`
          : notice.lastStatus
            ? ` · last answer: HTTP ${notice.lastStatus}`
            : "";
        ctx.print(`      ${tries}${next}${last}`);
      }
      printMore(ctx, id, data.nextCursor);
      if (data.revocations.length > 0) {
        ctx.print(
          `\n  ${plural(data.revocations.length, "sign-in revoke")} still being retried after a deletion (for ${DELIVERY_RETRY_HOURS}h):`,
        );
        for (const r of data.revocations) {
          ctx.print(
            `  ${when(r.createdAt)} ${badge(r.providerLabel)} ${r.email ?? r.userId} (${r.clientId})`,
          );
          ctx.print(
            `      ${plural(r.attempts, "attempt")} · next try ${when(r.nextAttemptAt)}${r.lastError ? ` · last error: ${r.lastError}` : ""}`,
          );
        }
      }
    },
  },
  "audit health": {
    capability: "audit.health",
    run: async (ctx) => {
      const id = "audit.health";
      const data = await ctx.rpc.audit.health({});
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      heading(
        ctx,
        "audit",
        `${capability(id).label}, last ${data.windowMinutes} minutes: ${data.tripped === 0 ? "all clear" : `${plural(data.tripped, "problem")}`}`,
      );
      for (const check of data.checks) {
        const limit = `${check.threshold}${check.unit === "percent" ? "%" : ""}`;
        ctx.print(
          `  ${badge(check.tripped ? "Tripped" : "OK")} ${check.label}: ${check.detail} (alerts at ${limit})`,
        );
      }
    },
  },
  "keys list": {
    capability: "keys.list",
    run: async (ctx) => {
      const data = await ctx.rpc.keys.list({});
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      heading(
        ctx,
        "keys",
        `${data.keys.length} ${data.keys.length === 1 ? "key" : "keys"} in JWKS`,
      );
      printKeys(ctx, data.keys);
    },
  },
  "keys retire": {
    capability: "keys.retire",
    run: async (ctx) => {
      const keyId = requireArg(ctx, "keys.retire", "<keyId>");
      const data = await ctx.rpc.keys.retire({ keyId });
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      ctx.print(
        `ok   Scheduled ${KEY_RETIRE_GRACE_HOURS}h grace-period retirement for key ${keyId}.`,
      );
      if (data.keys.some((k) => k.id === keyId && k.signing)) {
        ctx.print(`     ${KEY_SIGNING_HINT}`);
      }
      printKeys(ctx, data.keys);
    },
  },
  "keys prune": {
    capability: "keys.prune",
    run: async (ctx) => {
      const data = await ctx.rpc.keys.prune({});
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      ctx.print(
        `ok   Pruned ${data.pruned} expired signing ${data.pruned === 1 ? "key" : "keys"} from JWKS.`,
      );
      printKeys(ctx, data.keys);
    },
  },
  "keys revoke": {
    capability: "keys.revoke",
    run: async (ctx) => {
      const id = "keys.revoke";
      const cap = capability(id);
      const keyId = requireArg(ctx, id, "<keyId>");
      if (!ctx.flags.has("yes")) {
        throw new UsageError(
          `Not revoked: ${keyId}.\n${KEY_REVOKE_EFFECT}\nTo revoke: ${cap.cli} ${keyId} --yes`,
        );
      }
      const data = await ctx.rpc.keys.revoke({ keyId });
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      ctx.print(`ok   Revoked signing key ${keyId}: it is out of JWKS.`);
      const signer = data.keys.find((k) => k.signing);
      if (signer) {
        ctx.print(`     Signing now: ${signer.id}`);
      }
      printKeys(ctx, data.keys);
    },
  },
};

function printKeys(
  ctx: CommandContext,
  keys: Awaited<ReturnType<RpcClient["keys"]["list"]>>["keys"],
) {
  for (const key of keys) {
    ctx.print(
      `  ${badge(KEY_STATUS_LABEL[key.status])}${key.signing ? ` ${badge(KEY_SIGNING_LABEL)}` : ""} ${key.id}  ${key.alg}${key.crv ? ` (${key.crv})` : ""} · Signs from ${when(key.createdAt)} · Expires ${when(key.expiresAt)}`,
    );
  }
}
