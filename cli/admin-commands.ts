// Command table for `bun run admin <area> <action>` (entry point: cli/admin.ts).
// One entry per CLI capability in src/lib/admin-catalog.ts; every command calls the SAME typed oRPC
// procedure the Web admin pages call, and prints the SAME labels/status words as the Web badges.
// No Bun-only imports here so tests/admin-alignment.test.ts can import the table.
import type { ContractRouterClient } from "@orpc/contract";
import type { Contract } from "../src/contract";
import type { OAuthClient } from "../src/contract/admin";
import {
  AUDIT_CATEGORIES,
  AUDIT_CATEGORY_LABEL,
  AUDIT_NO_ACTOR_LABEL,
  AUDIT_OUTCOMES,
  AUDIT_OUTCOME_LABEL,
  AUDIT_RETENTION_DAYS,
  CLIENT_ACCESS_LABEL,
  CLIENT_SAVE_OUTCOME_LABEL,
  CLIENT_STATUS_LABEL,
  CLIENT_TYPES,
  CLIENT_TYPE_LABEL,
  FIRST_PARTY_LABEL,
  KEY_RETIRE_GRACE_HOURS,
  KEY_SIGNING_HINT,
  KEY_SIGNING_LABEL,
  KEY_STATUS_LABEL,
  LIST_DEFAULT_LIMIT,
  USER_REVOKE_EFFECT,
  USER_ROLE_LABEL,
  adminArea,
  capability,
  clientAccess,
  clientStatus,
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

function parseLimit(ctx: CommandContext, id: AdminCapabilityId): number {
  const raw = flag(ctx, "limit");
  if (raw === undefined) {
    return LIST_DEFAULT_LIMIT;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    usage(id, `--limit must be a positive integer (got ${raw}).`);
  }
  return n;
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

/** "100 of 412 shown" when the page is a slice of the matches (same numbers as the Web). */
function shown(count: number, matched: number): string {
  return count < matched ? `${count} of ${matched} shown` : `${count} shown`;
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

function printClient(ctx: CommandContext, client: OAuthClient) {
  const badges = [
    badge(CLIENT_STATUS_LABEL[clientStatus(client)]),
    badge(CLIENT_TYPE_LABEL[client.applicationType]),
    ...(client.applicationType === "service"
      ? []
      : [badge(CLIENT_ACCESS_LABEL[clientAccess(client)])]),
    ...(client.skipConsent && client.applicationType !== "service"
      ? [badge(FIRST_PARTY_LABEL)]
      : []),
  ];
  ctx.print(`  ${badges.join(" ")} ${client.name}  (${client.clientId})`);
  if (client.applicationType === "service") {
    ctx.print(`      Service scopes: ${client.clientCredentialsScopes.join(" ") || "—"}`);
    return;
  }
  ctx.print(`      Redirect URIs:  ${client.redirectUris.join(", ") || "—"}`);
  ctx.print(`      Logout URIs:    ${client.postLogoutRedirectUris.join(", ") || "—"}`);
  ctx.print(`      Scopes:         ${client.scopes.join(" ") || "—"}`);
}

function printSecret(ctx: CommandContext, clientId: string, secret: string | null) {
  if (!secret) {
    return;
  }
  ctx.print(`  Client secret for ${clientId} (shown once — store it in NodeWarden now):`);
  ctx.print(`  ${secret}`);
}

async function findClient(ctx: CommandContext, clientId: string): Promise<OAuthClient | null> {
  const { clients } = await ctx.rpc.clients.list({});
  return clients.find((c) => c.clientId === clientId) ?? null;
}

/** clients.update with a fixed patch (disable/enable/staff-only/open/rotate). */
function clientToggle(
  id: AdminCapabilityId,
  patch: { disabled?: boolean; staffOnly?: boolean; rotate?: boolean },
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
      const data = await ctx.rpc.clients.list({});
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      heading(ctx, "clients", `${data.clients.length} registered`);
      for (const client of data.clients) {
        printClient(ctx, client);
      }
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
        ...(type === "service"
          ? { clientCredentialsScopes: scopes }
          : {
              redirectUris: flags(ctx, "redirect"),
              postLogoutRedirectUris: logout.length > 0 ? logout : undefined,
              scopes: scopes.length > 0 ? scopes : undefined,
              staffOnly: ctx.flags.has("staff-only"),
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
        redirectUris: redirects.length > 0 ? redirects : undefined,
        postLogoutRedirectUris: logout.length > 0 ? logout : undefined,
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
  "users list": {
    capability: "users.list",
    run: async (ctx) => {
      const data = await ctx.rpc.users.list({
        search: flag(ctx, "search"),
        limit: parseLimit(ctx, "users.list"),
      });
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      const { summary } = data;
      heading(
        ctx,
        "users",
        `Users ${summary.totalUsers} · ${USER_ROLE_LABEL.staff} ${summary.adminUsers} · Active sessions ${summary.activeSessions} · ${shown(data.users.length, data.matched)}`,
      );
      for (const user of data.users) {
        const role = userRole(user);
        const tags = [
          ...(role === "staff" ? [badge(USER_ROLE_LABEL.staff)] : []),
          badge(plural(user.activeSessions, "session")),
          ...(user.appTokens > 0 ? [badge(plural(user.appTokens, "app token"))] : []),
        ];
        ctx.print(`  ${tags.join(" ")} ${user.email}  (${user.id})`);
        ctx.print(
          `      Name: ${user.name} · Last active: ${when(user.lastSessionAt)} · Joined: ${when(user.createdAt)}`,
        );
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
        const { users } = await ctx.rpc.users.list({ search: email });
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
      const data = await ctx.rpc.audit.list({
        category,
        outcome,
        search: flag(ctx, "search"),
        limit: parseLimit(ctx, id),
      });
      if (ctx.json) {
        printJson(ctx, data);
        return;
      }
      const s = data.summary24h;
      heading(
        ctx,
        "audit",
        `24h total ${s.total} · ${AUDIT_OUTCOME_LABEL.success} ${s.succeeded} · ${AUDIT_OUTCOME_LABEL.failure} ${s.failed} · ${AUDIT_CATEGORY_LABEL.admin} ${s.admin} · ${shown(data.events.length, data.matched)}`,
      );
      for (const ev of data.events) {
        const where = [ev.ip, ev.country].filter(Boolean).join(" · ");
        ctx.print(
          `  ${when(ev.createdAt)} ${badge(AUDIT_OUTCOME_LABEL[ev.outcome])} ${badge(AUDIT_CATEGORY_LABEL[ev.category])} ${ev.action}${ev.target ? ` ${ev.target}` : ""}${where ? ` (${where})` : ""}`,
        );
        ctx.print(
          `      ${ev.actorEmail ?? AUDIT_NO_ACTOR_LABEL}${ev.detail ? ` · ${ev.detail}` : ""}`,
        );
      }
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
};

function printKeys(
  ctx: CommandContext,
  keys: Awaited<ReturnType<RpcClient["keys"]["list"]>>["keys"],
) {
  for (const key of keys) {
    ctx.print(
      `  ${badge(KEY_STATUS_LABEL[key.status])}${key.signing ? ` ${badge(KEY_SIGNING_LABEL)}` : ""} ${key.id}  ${key.alg}${key.crv ? ` (${key.crv})` : ""} · Created ${when(key.createdAt)} · Expires ${when(key.expiresAt)}`,
    );
  }
}
