// What the walk asks of Cloudflare, as the permissions a token needs for it (plans/product.md stage
// 3): the preflight (cli/preflight-checks.ts) probes one harmless read per permission, names the
// ones Cloudflare refuses, and links to a token-creation form with every permission the walk needs
// filled in. The target runner's "no Cloudflare credentials" message links to the same form. No I/O
// here: tests load it.
//
// The link is Cloudflare's "API token template URL" for an account-owned token
// (https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/):
//
//   https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=[ENCODED]&name=[NAME]
//
// where `permissionGroupKeys` is a URL-encoded JSON array of `{"key": …, "type": "read"|"edit"}` and
// `:account` is the account id (the dashboard asks which account when it is left as `:account`).
// The page lists the short keys it documents (workers_scripts, workers_kv_storage, workers_routes,
// d1, queues, zone, dns, access, access_acct, …). An account-token form shows a notice for a key it
// can't resolve; it can't preselect a zone, so zone permissions land on "All zones". Two keys the
// page doesn't list come from Void 1.20's own token links (node_modules/void/dist: `email_sending`
// in its email token link, `access_service_token` in its platform token link). Turnstile has no
// documented key, so the form can't fill it in: the preflight says to add it by hand.

/** Each permission the walk may need, by our own id. */
export const PERMISSION_IDS = [
  "workers-scripts",
  "workers-kv",
  "d1",
  "queues",
  "turnstile",
  "zone",
  "dns",
  "workers-routes",
  "email-sending",
  "access-apps",
  "access-service-tokens",
  "access-organizations",
] as const;
export type PermissionId = (typeof PERMISSION_IDS)[number];

export interface CloudflarePermission {
  readonly id: PermissionId;
  /** Where the dashboard lists it: an account permission or a zone permission. */
  readonly scope: "account" | "zone";
  /** The permission group's name in the dashboard. */
  readonly label: string;
  readonly level: "read" | "edit";
  /** The template URL's key, or null when Cloudflare documents none (added by hand). */
  readonly templateKey: string | null;
  /** What the walk does with it. */
  readonly why: string;
  /** Needed only when the walk sets up Cloudflare Access (`--with access`). */
  readonly accessOnly: boolean;
}

const P = (
  id: PermissionId,
  scope: CloudflarePermission["scope"],
  label: string,
  level: CloudflarePermission["level"],
  templateKey: string | null,
  why: string,
  accessOnly = false,
): CloudflarePermission => ({ id, scope, label, level, templateKey, why, accessOnly });

export const PERMISSIONS: Readonly<Record<PermissionId, CloudflarePermission>> = {
  "workers-scripts": P(
    "workers-scripts",
    "account",
    "Workers Scripts",
    "edit",
    "workers_scripts",
    "the service itself, its secrets, schedules, queue consumers and hostname",
  ),
  "workers-kv": P(
    "workers-kv",
    "account",
    "Workers KV Storage",
    "edit",
    "workers_kv_storage",
    "the cache",
  ),
  d1: P("d1", "account", "D1", "edit", "d1", "the database and its migrations"),
  queues: P("queues", "account", "Queues", "edit", "queues", "the retry and notice queues"),
  turnstile: P("turnstile", "account", "Turnstile", "edit", null, "the bot check's widget"),
  zone: P("zone", "zone", "Zone", "read", "zone", "finding the domain's zone"),
  dns: P("dns", "zone", "DNS", "edit", "dns", "the hostname's and email's DNS records"),
  "workers-routes": P(
    "workers-routes",
    "zone",
    "Workers Routes",
    "edit",
    "workers_routes",
    "the service's hostname",
  ),
  "email-sending": P(
    "email-sending",
    "zone",
    "Email Sending",
    "edit",
    "email_sending",
    "sending sign-in codes from the hostname",
  ),
  "access-apps": P(
    "access-apps",
    "account",
    "Access: Apps and Policies",
    "edit",
    "access",
    "the Access application in front of the admin area",
    true,
  ),
  "access-service-tokens": P(
    "access-service-tokens",
    "account",
    "Access: Service Tokens",
    "edit",
    "access_service_token",
    "the command-line tools' service token",
    true,
  ),
  "access-organizations": P(
    "access-organizations",
    "account",
    "Access: Organizations, Identity Providers, and Groups",
    "edit",
    "access_acct",
    "the team domain and the one-time PIN login method",
    true,
  ),
};

/** The permissions the walk needs: Access's only when it sets Access up. */
export function permissionsFor(options: { readonly access: boolean }): Array<CloudflarePermission> {
  return PERMISSION_IDS.flatMap((id) =>
    options.access || !PERMISSIONS[id].accessOnly ? [PERMISSIONS[id]] : [],
  );
}

/** "Account → Workers Scripts → Edit", as the dashboard's token form shows it. */
export function permissionLabel(permission: CloudflarePermission): string {
  return `${permission.scope === "account" ? "Account" : "Zone"} → ${permission.label} → ${permission.level === "edit" ? "Edit" : "Read"}`;
}

/** The dashboard's form for a new account-owned token with these permissions filled in. */
export function tokenCreationUrl(
  permissions: ReadonlyArray<CloudflarePermission>,
  options: { readonly account: string | null; readonly name: string },
): string {
  const keys = permissions.flatMap((permission) =>
    permission.templateKey ? [{ key: permission.templateKey, type: permission.level }] : [],
  );
  // As the page writes it: `to` with its slashes, the rest percent-encoded.
  return `https://dash.cloudflare.com/?to=/${options.account || ":account"}/api-tokens&permissionGroupKeys=${encodeURIComponent(JSON.stringify(keys))}&name=${encodeURIComponent(options.name)}`;
}

/** The permissions the form can't fill in: the person adds them by hand. */
export function addedByHand(
  permissions: ReadonlyArray<CloudflarePermission>,
): Array<CloudflarePermission> {
  return permissions.filter((permission) => permission.templateKey === null);
}

/** The token's name in the dashboard: "Remy ID remy-id-staging". */
export function tokenName(worker: string): string {
  return `Remy ID ${worker}`;
}

/**
 * The lines that tell a person how to get a token: the link, what to add by hand, and the zone.
 * `zone`: the instance's zone, to narrow the zone permissions to.
 */
export function tokenAdvice(
  permissions: ReadonlyArray<CloudflarePermission>,
  options: { readonly account: string | null; readonly worker: string; readonly zone: string },
): Array<string> {
  const byHand = addedByHand(permissions);
  return [
    "Create a Cloudflare API token with what the setup needs (this link fills in the form):",
    `  ${tokenCreationUrl(permissions, { account: options.account, name: tokenName(options.worker) })}`,
    ...(byHand.length > 0
      ? [
          `  Add ${byHand.map(permissionLabel).join(" and ")} by hand: the form can't fill ${byHand.length === 1 ? "it" : "them"} in.`,
        ]
      : []),
    `  The form puts the zone permissions on all zones: you may narrow them to ${options.zone}.`,
  ];
}

/** Cloudflare's codes for "this account is not entitled to Email Sending" (Void 1.20 knows both). */
export const EMAIL_SENDING_NOT_ENTITLED = new Set([2036, 10_105]);

/** Cloudflare's codes for a token that lacks a permission (Authentication error, Unauthorized). */
const PERMISSION_CODES = new Set([10_000, 9109]);

/** Why Cloudflare refused a request: a missing permission, a missing entitlement, or another. */
export type Refusal = "permission" | "entitlement" | "other";

export function classifyRefusal(res: {
  readonly status: number;
  readonly codes?: ReadonlyArray<number>;
}): Refusal {
  const codes = res.codes ?? [];
  if (codes.some((code) => EMAIL_SENDING_NOT_ENTITLED.has(code))) {
    return "entitlement";
  }
  if (
    res.status === 401 ||
    res.status === 403 ||
    codes.some((code) => PERMISSION_CODES.has(code))
  ) {
    return "permission";
  }
  return "other";
}

/** Where an account turns on Workers Paid (Email Sending and Queues need it). */
export function workersPlansUrl(account: string | null): string {
  return `https://dash.cloudflare.com/?to=/${account || ":account"}/workers/plans`;
}
