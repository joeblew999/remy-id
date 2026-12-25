// The preflight's checks (plans/product.md stage 3): before the walk changes anything, is the
// Cloudflare token good enough for every step? Each check is one harmless read, so it changes
// nothing and can run any time:
//
//   the token       an API token: `GET /user/tokens/verify` (a user's token), else
//                   `GET /accounts/{a}/tokens/verify` (an account's token); a CLI's OAuth login
//                   (cli/cloudflare-login.ts) has no verify endpoint and is checked by the rest
//   the account     `GET /accounts`: the token can use CLOUDFLARE_ACCOUNT_ID
//   each API        one list per permission the walk needs (cli/cloudflare-permissions.ts):
//                   Workers scripts, KV, D1, Queues, Turnstile; on the zone, DNS, Workers routes
//                   and Email Sending; Access's three only when the walk sets Access up
//   the zone        `GET /zones?name=<zone>`: on this account and active (a token without Zone
//                   Read sees no zone at all, so a missing zone names both causes)
//   Email Sending   available on the account (Cloudflare's "not entitled" codes: Workers Paid)
//
// A refused read (HTTP 401/403, Cloudflare's code 10000) names the permission. A read proves the
// API answers this token; a token given only Read where the walk writes passes here and fails at
// that step, which is why the link gives Edit where the walk writes. No Bun-only APIs and no
// output: the script (cli/preflight.ts) prints, and tests run this against the fake Cloudflare.
import type { DeployTarget } from "../src/lib/deploy-targets";
import { ACCESS_DASHBOARD_STEPS, readOrganization } from "./admin-access";
import { str } from "./cloudflare-api";
import type { CfApi, CfResult } from "./cloudflare-api";
import {
  PERMISSIONS,
  classifyRefusal,
  permissionLabel,
  permissionsFor,
  tokenAdvice,
  tokenCreationUrl,
  tokenName,
  workersPlansUrl,
} from "./cloudflare-permissions";
import type { CloudflarePermission, PermissionId } from "./cloudflare-permissions";
import { z } from "zod";

/** Where the token came from: the environment (an API token) or a CLI's OAuth login. */
export type PreflightCredential =
  | { readonly kind: "api-token" }
  | { readonly kind: "login"; readonly source: string };

export interface PreflightOptions {
  readonly target: DeployTarget;
  /** Check Cloudflare Access's permissions too (the walk sets Access up). */
  readonly access: boolean;
  readonly credential: PreflightCredential;
}

/** ok; missing: the token lacks a permission; problem: something else is in the way. */
export type CheckStatus = "ok" | "missing" | "problem" | "skipped";

export interface PreflightCheck {
  readonly id: string;
  readonly label: string;
  readonly status: CheckStatus;
  readonly detail: string;
  /** The permission a "missing" check names. */
  readonly permission?: PermissionId;
}

export interface PermissionView {
  readonly id: PermissionId;
  readonly label: string;
  readonly scope: "account" | "zone";
  readonly level: "read" | "edit";
  readonly why: string;
}

export interface PreflightReport {
  readonly ready: boolean;
  readonly target: string;
  /** The target's service name, which names the token ("Remy ID <worker>"). */
  readonly worker: string;
  readonly account: string;
  readonly zone: string;
  readonly credential: PreflightCredential;
  readonly checks: ReadonlyArray<PreflightCheck>;
  /** What the walk needs (Access's only when it sets Access up). */
  readonly needed: ReadonlyArray<PermissionView>;
  /** What Cloudflare refused. */
  readonly missing: ReadonlyArray<PermissionView>;
  /** A form for a new token with everything needed, when the token isn't enough. */
  readonly tokenUrl: string | null;
}

function view(permission: CloudflarePermission): PermissionView {
  return {
    id: permission.id,
    label: permissionLabel(permission),
    scope: permission.scope,
    level: permission.level,
    why: permission.why,
  };
}

function said(res: CfResult): string {
  return `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}`;
}

/** One API's check from its read: ok, the permission missing, or another problem. */
function probeCheck(id: PermissionId, res: CfResult): PreflightCheck {
  const permission = PERMISSIONS[id];
  const label = permission.label;
  if (res.ok) {
    return { id, label, status: "ok", detail: `answers (${permission.why})`, permission: id };
  }
  if (classifyRefusal(res) === "permission") {
    return {
      id,
      label,
      status: "missing",
      detail: `refused (${said(res)}): needs ${permissionLabel(permission)}`,
      permission: id,
    };
  }
  return {
    id,
    label,
    status: "problem",
    detail: `Cloudflare answered ${said(res)}`,
    permission: id,
  };
}

const VerifySchema = z.object({ status: z.string(), expires_on: z.string().nullish() });

/** The API token: a user's or an account's, and active. */
async function tokenCheck(api: CfApi, credential: PreflightCredential): Promise<PreflightCheck> {
  if (credential.kind === "login") {
    return {
      id: "token",
      label: "Cloudflare token",
      status: "ok",
      detail: `from your ${credential.source} login (an OAuth token: the reads below are its check)`,
    };
  }
  const user = await api.request("GET", "/user/tokens/verify");
  const account = user.ok
    ? null
    : await api.request("GET", `/accounts/${encodeURIComponent(api.account)}/tokens/verify`);
  const res = user.ok ? user : account;
  const whose = user.ok ? "a user API token" : "an account API token";
  const parsed = res?.ok ? VerifySchema.safeParse(res.result) : null;
  if (!res || !parsed?.success) {
    return {
      id: "token",
      label: "Cloudflare token",
      status: "problem",
      detail: `Cloudflare doesn't accept CLOUDFLARE_API_TOKEN (${said(user)}${account ? `; as an account token: ${said(account)}` : ""})`,
    };
  }
  const until = parsed.data.expires_on ? `, until ${parsed.data.expires_on.slice(0, 10)}` : "";
  return parsed.data.status === "active"
    ? { id: "token", label: "Cloudflare token", status: "ok", detail: `${whose}, active${until}` }
    : {
        id: "token",
        label: "Cloudflare token",
        status: "problem",
        detail: `${whose}, ${parsed.data.status}: Cloudflare won't use it`,
      };
}

const AccountsSchema = z.array(z.object({ id: z.string(), name: z.string().catch("") }));

/** The token can use CLOUDFLARE_ACCOUNT_ID. */
async function accountCheck(api: CfApi): Promise<PreflightCheck> {
  const res = await api.request("GET", "/accounts", { query: { per_page: 50 } });
  const accounts = res.ok ? AccountsSchema.safeParse(res.result) : null;
  if (!accounts?.success) {
    return {
      id: "account",
      label: "Cloudflare account",
      status: "problem",
      detail: `the token's accounts can't be listed (${said(res)})`,
    };
  }
  const found = accounts.data.find((a) => a.id === api.account);
  return found
    ? {
        id: "account",
        label: "Cloudflare account",
        status: "ok",
        detail: `${found.id}${found.name ? ` (${found.name})` : ""}`,
      }
    : {
        id: "account",
        label: "Cloudflare account",
        status: "problem",
        detail: `the token can't use account ${api.account} (it can use: ${accounts.data.map((a) => a.id).join(", ") || "none"})`,
      };
}

const ZoneSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string().catch(""),
  account: z.object({ id: z.string() }).nullish().catch(null),
});

/** The instance's zone: on this account and active. Its id, for the zone's reads. */
async function zoneCheck(
  api: CfApi,
  zone: string,
): Promise<{ check: PreflightCheck; zoneId: string | null }> {
  const res = await api.request("GET", "/zones", { query: { name: zone } });
  if (!res.ok) {
    return { check: probeCheck("zone", res), zoneId: null };
  }
  const rows = z.array(z.unknown()).safeParse(res.result).data ?? [];
  const found = rows
    .map((row) => ZoneSchema.safeParse(row).data)
    .find((row) => row !== undefined && row.name === zone);
  if (!found) {
    return {
      check: {
        id: "zone",
        label: `Zone ${zone}`,
        status: "missing",
        detail: `Cloudflare shows this token no zone ${zone}: add the domain to this account (its DNS on Cloudflare), or give the token ${permissionLabel(PERMISSIONS.zone)} on it`,
        permission: "zone",
      },
      zoneId: null,
    };
  }
  if (found.account && found.account.id !== api.account) {
    return {
      check: {
        id: "zone",
        label: `Zone ${zone}`,
        status: "problem",
        detail: `the zone is on another Cloudflare account (${found.account.id}), not ${api.account}`,
      },
      zoneId: null,
    };
  }
  if (found.status !== "active") {
    return {
      check: {
        id: "zone",
        label: `Zone ${zone}`,
        status: "problem",
        detail: `the zone is ${found.status || "not active"}: Cloudflare must finish adding it (its nameservers) first`,
      },
      zoneId: found.id,
    };
  }
  return {
    check: { id: "zone", label: `Zone ${zone}`, status: "ok", detail: "on this account, active" },
    zoneId: found.id,
  };
}

/** Email Sending on the zone: readable, and available on the account (Workers Paid). */
function emailSendingCheck(res: CfResult, host: string, account: string): PreflightCheck {
  const refusal = res.ok ? null : classifyRefusal(res);
  if (refusal === "entitlement") {
    return {
      id: "email-sending",
      label: "Email Sending",
      status: "problem",
      detail: `not available on this account (${said(res)}): it needs the Workers Paid plan, ${workersPlansUrl(account)}`,
      permission: "email-sending",
    };
  }
  const check = probeCheck("email-sending", res);
  if (check.status !== "ok") {
    return check;
  }
  const onboarded = (z.array(z.unknown()).safeParse(res.result).data ?? []).some(
    (row) => str(row, "name") === host,
  );
  return {
    ...check,
    detail: onboarded ? `available; ${host} is onboarded` : `available (${host} not onboarded yet)`,
  };
}

const ACCOUNT_PROBES: ReadonlyArray<[PermissionId, string]> = [
  ["workers-scripts", "/workers/scripts"],
  ["workers-kv", "/storage/kv/namespaces"],
  ["d1", "/d1/database"],
  ["queues", "/queues"],
  ["turnstile", "/challenges/widgets"],
];

const ZONE_PROBES: ReadonlyArray<[PermissionId, string]> = [
  ["dns", "/dns_records"],
  ["workers-routes", "/workers/routes"],
  ["email-sending", "/email/sending/subdomains"],
];

/** Access's three: the organization (Zero Trust on), the applications, the service tokens. */
async function accessChecks(api: CfApi): Promise<Array<PreflightCheck>> {
  const base = `/accounts/${encodeURIComponent(api.account)}/access`;
  const [org, apps, tokens] = await Promise.all([
    readOrganization(api),
    api.request("GET", `${base}/apps`, { query: { per_page: 5 } }),
    api.request("GET", `${base}/service_tokens`, { query: { per_page: 5 } }),
  ]);
  const permission = PERMISSIONS["access-organizations"];
  const orgCheck: PreflightCheck =
    org.kind === "on"
      ? {
          id: "access-organizations",
          label: permission.label,
          status: "ok",
          detail: `Zero Trust is on (${org.teamDomain})`,
          permission: "access-organizations",
        }
      : org.kind === "no-permission"
        ? {
            id: "access-organizations",
            label: permission.label,
            status: "missing",
            detail: `refused (${org.detail}): needs ${permissionLabel(permission)}`,
            permission: "access-organizations",
          }
        : {
            id: "access-organizations",
            label: permission.label,
            status: "problem",
            detail:
              org.kind === "off"
                ? `Zero Trust is not on for this account (${org.detail}). ${ACCESS_DASHBOARD_STEPS.zeroTrust}`
                : `Cloudflare answered ${org.detail}`,
            permission: "access-organizations",
          };
  return [orgCheck, probeCheck("access-apps", apps), probeCheck("access-service-tokens", tokens)];
}

/** Every check, in order, and whether the walk can start. */
export async function checkCloudflare(
  api: CfApi,
  options: PreflightOptions,
): Promise<PreflightReport> {
  const { target } = options;
  const needed = permissionsFor({ access: options.access });
  const checks: Array<PreflightCheck> = [];
  const token = await tokenCheck(api, options.credential);
  checks.push(token);
  // A token Cloudflare doesn't accept fails every read: nothing more to learn.
  if (token.status === "ok") {
    checks.push(await accountCheck(api));
    const account = `/accounts/${encodeURIComponent(api.account)}`;
    const reads = await Promise.all(
      ACCOUNT_PROBES.map(([id, path]) =>
        api.request("GET", `${account}${path}`, { query: { per_page: 5 } }),
      ),
    );
    ACCOUNT_PROBES.forEach(([id], i) => {
      const res = reads[i];
      if (res) {
        checks.push(probeCheck(id, res));
      }
    });
    const zone = await zoneCheck(api, target.zone);
    checks.push(zone.check);
    if (zone.zoneId) {
      const at = `/zones/${encodeURIComponent(zone.zoneId)}`;
      const zoneReads = await Promise.all(
        ZONE_PROBES.map(([, path]) =>
          api.request(
            "GET",
            `${at}${path}`,
            path === "/dns_records" ? { query: { per_page: 5 } } : {},
          ),
        ),
      );
      ZONE_PROBES.forEach(([id], i) => {
        const res = zoneReads[i];
        if (res) {
          checks.push(
            id === "email-sending"
              ? emailSendingCheck(res, target.host, api.account)
              : probeCheck(id, res),
          );
        }
      });
    } else {
      for (const [id] of ZONE_PROBES) {
        checks.push({
          id,
          label: PERMISSIONS[id].label,
          status: "skipped",
          detail: "not checked: needs the zone",
          permission: id,
        });
      }
    }
    if (options.access) {
      checks.push(...(await accessChecks(api)));
    } else {
      checks.push({
        id: "access",
        label: "Cloudflare Access",
        status: "skipped",
        detail: "not checked: the walk sets it up only when chosen (--with access)",
      });
    }
  }
  const refused = new Set(
    checks.flatMap((check) =>
      check.status === "missing" && check.permission ? [check.permission] : [],
    ),
  );
  const missing = needed.filter((permission) => refused.has(permission.id));
  const ready = checks.every((check) => check.status === "ok" || check.status === "skipped");
  const tokenProblem = token.status !== "ok";
  return {
    ready,
    target: target.name,
    worker: target.worker,
    account: api.account,
    zone: target.zone,
    credential: options.credential,
    checks,
    needed: needed.map(view),
    missing: missing.map(view),
    tokenUrl:
      missing.length > 0 || tokenProblem
        ? tokenCreationUrl(needed, { account: api.account, name: tokenName(target.worker) })
        : null,
  };
}

const MARK: Readonly<Record<CheckStatus, string>> = {
  ok: "ok  ",
  missing: "!!  ",
  problem: "!!  ",
  skipped: "--  ",
};

/**
 * The report as lines for a person. `rerun`: the command that runs the preflight again (null: the
 * caller says what to run);
 * `tokenPlace`: where the token is kept (the env store's file), when it is a file.
 */
export function preflightLines(
  report: PreflightReport,
  options: { readonly rerun: string | null; readonly tokenPlace: string | null },
): Array<string> {
  const width = Math.max(...report.checks.map((check) => check.label.length));
  const lines = report.checks.map(
    (check) => `${MARK[check.status]} ${check.label.padEnd(width)}  ${check.detail}`,
  );
  if (report.ready) {
    return [...lines, "", "Ready: the token reaches everything the walk uses."];
  }
  const login = report.credential.kind === "login" ? report.credential.source : null;
  const fromLogin = login !== null;
  const out = [...lines, "", "Not ready. Nothing was changed."];
  if (report.missing.length > 0) {
    out.push(
      `${login ? `Your ${login} login` : "The token"} is missing ${report.missing.length === 1 ? "this permission" : `these ${report.missing.length} permissions`}: ${report.missing.map((p) => p.label).join(", ")}.`,
    );
  }
  if (report.tokenUrl) {
    out.push(
      ...tokenAdvice(
        report.needed.map((p) => PERMISSIONS[p.id]),
        { account: report.account, worker: report.worker, zone: report.zone },
      ),
      `Then set CLOUDFLARE_API_TOKEN to it${options.tokenPlace ? `, or put CLOUDFLARE_API_TOKEN=… in ${options.tokenPlace}` : ""}${fromLogin ? " (an API token is used instead of the login)" : ""}.`,
    );
  }
  if (options.rerun) {
    out.push(`Run it again: ${options.rerun}`);
  }
  return out;
}
