// The Access pieces of a target on Cloudflare (plans/admin-access.md), found and changed by their
// exact names (src/lib/admin-access.ts adminAccessNames): the self-hosted application
// `<worker> staff` on the target's host, its reusable policies `<worker> staff` (Allow: the
// target's ADMIN_EMAILS, signing in with the one-time PIN) and `<worker> cli` (Service Auth: the
// CLI's service token), and the service token `<worker>-cli`. The account's Zero Trust
// organization (its team domain) and its One-time PIN login method are the account's, shared by
// every target and by other services: read, and the login method added when missing, never removed.
//
// Void has no command for Access on a direct Cloudflare deploy (`void platform zero-trust` manages
// only projects on a Void platform), so these go through Cloudflare's API with the Shared
// CLOUDFLARE_API_TOKEN (cli/cloudflare-api.ts). Pure apart from the API (and askEdge, one plain
// request without credentials): the vault, the Worker and the live proof are cli/setup-access.ts's,
// and tests/admin-access.test.ts runs this on a fake Zero Trust account.
import {
  ACCESS_SESSION_DURATION,
  SERVICE_TOKEN_DURATION,
  SERVICE_TOKEN_WARN_DAYS,
  adminAccessDestinations,
  adminAccessNames,
} from "../src/lib/admin-access";
import { z } from "zod";
import type { DeployTarget } from "../src/lib/deploy-targets";
import { createRpcClient } from "../src/lib/rpc-client";
import { arr, listAll, str } from "./cloudflare-api";
import type { CfApi } from "./cloudflare-api";
import type { Leftover, StepReport } from "./environment";

/** The dashboard steps the owner does once, named exactly when the API says one is missing. */
export const ACCESS_DASHBOARD_STEPS = {
  zeroTrust:
    "Turn on Zero Trust on the Free plan (up to 50 users): Cloudflare dashboard → Zero Trust → pick a team name → Free plan (Cloudflare may ask for a billing profile, even on Free).",
  permissions:
    "Give the Shared CLOUDFLARE_API_TOKEN these account permissions (Cloudflare dashboard → API Tokens → the token → Edit): Access: Apps and Policies Write · Access: Service Tokens Write · Access: Organizations, Identity Providers, and Groups Write (Read is enough once One-time PIN is a login method).",
  oneTimePin:
    "Add One-time PIN as a login method: Cloudflare dashboard → Zero Trust → Settings → Authentication → Login methods → Add new → One-time PIN.",
} as const;

const DAY_MS = 86_400_000;

const accountPath = (api: CfApi, suffix: string) =>
  `/accounts/${encodeURIComponent(api.account)}/access${suffix}`;

/** The account's Zero Trust organization: on (with its team domain), off, or not readable. */
export type OrgState =
  | { readonly kind: "on"; readonly teamDomain: string }
  | { readonly kind: "off"; readonly detail: string }
  | { readonly kind: "no-permission"; readonly detail: string }
  | { readonly kind: "unknown"; readonly detail: string };

/** What a failed answer says: `HTTP 403: <Cloudflare's errors>`. */
function httpDetail(res: { status: number; errors: string }): string {
  return `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}`;
}

/** Reads the account's Zero Trust organization (its `auth_domain` is the team domain). */
export async function readOrganization(api: CfApi): Promise<OrgState> {
  const res = await api.request("GET", accountPath(api, "/organizations"));
  const authDomain = str(res.result, "auth_domain");
  if (res.ok && authDomain) {
    return { kind: "on", teamDomain: `https://${authDomain}` };
  }
  if (res.status === 401 || res.status === 403) {
    return { kind: "no-permission", detail: httpDetail(res) };
  }
  if (res.ok || res.status === 404 || /not.?found|not enabled|no organization/i.test(res.errors)) {
    return { kind: "off", detail: res.ok ? "no team domain" : httpDetail(res) };
  }
  return { kind: "unknown", detail: httpDetail(res) };
}

/** Why the setup item can't go on, with the dashboard step for an organization that isn't usable. */
export function organizationProblem(org: OrgState): string | null {
  if (org.kind === "on") {
    return null;
  }
  if (org.kind === "off") {
    return `Zero Trust is not on for this Cloudflare account (${org.detail}).\n${ACCESS_DASHBOARD_STEPS.zeroTrust}`;
  }
  if (org.kind === "no-permission") {
    return `Cloudflare refused to show the Zero Trust organization (${org.detail}): the token has no Access permissions, or Zero Trust is not on yet.\n${ACCESS_DASHBOARD_STEPS.permissions}\nIf Zero Trust is not on yet: ${ACCESS_DASHBOARD_STEPS.zeroTrust}`;
  }
  return `Cloudflare didn't answer about the Zero Trust organization (${org.detail}). Try again in a minute.`;
}

export interface AccessApp {
  readonly id: string;
  readonly name: string;
  readonly aud: string;
  readonly uris: ReadonlyArray<string>;
  readonly policyIds: ReadonlyArray<string>;
}
export interface AccessPolicy {
  readonly id: string;
  readonly name: string;
  readonly decision: string;
  /** Emails an Allow policy includes, lower-cased. */
  readonly emails: ReadonlyArray<string>;
  /** Service tokens a Service Auth policy includes. */
  readonly tokenIds: ReadonlyArray<string>;
}
export interface AccessToken {
  readonly id: string;
  readonly name: string;
  readonly clientId: string;
  /** ISO time, or "" when Cloudflare didn't say. */
  readonly expiresAt: string;
}

/** The target's Access pieces on Cloudflare, by exact name. */
export interface AccessPieces {
  readonly org: OrgState;
  readonly apps: ReadonlyArray<AccessApp>;
  readonly staffPolicies: ReadonlyArray<AccessPolicy>;
  readonly cliPolicies: ReadonlyArray<AccessPolicy>;
  readonly tokens: ReadonlyArray<AccessToken>;
  /** Set when a list couldn't be read: the pieces are then unknown, not absent. */
  readonly error?: string;
}

function readApp(item: unknown): AccessApp {
  return {
    id: str(item, "id"),
    name: str(item, "name"),
    aud: str(item, "aud"),
    uris: arr(item, "destinations")
      .map((d) => str(d, "uri"))
      .filter(Boolean),
    policyIds: arr(item, "policies")
      .map((p) => str(p, "id"))
      .filter(Boolean),
  };
}

/** The two include rules the target's policies use: `{ email: { email } }`, `{ service_token: { token_id } }`. */
const EmailRuleSchema = z.object({ email: z.object({ email: z.string() }) });
const ServiceTokenRuleSchema = z.object({ service_token: z.object({ token_id: z.string() }) });

function readPolicy(item: unknown): AccessPolicy {
  const include = arr(item, "include");
  return {
    id: str(item, "id"),
    name: str(item, "name"),
    decision: str(item, "decision"),
    emails: include.flatMap((rule) => {
      const parsed = EmailRuleSchema.safeParse(rule);
      return parsed.success ? [parsed.data.email.email.toLowerCase()] : [];
    }),
    tokenIds: include.flatMap((rule) => {
      const parsed = ServiceTokenRuleSchema.safeParse(rule);
      return parsed.success ? [parsed.data.service_token.token_id] : [];
    }),
  };
}

function readToken(item: unknown): AccessToken {
  return {
    id: str(item, "id"),
    name: str(item, "name"),
    clientId: str(item, "client_id"),
    expiresAt: str(item, "expires_at"),
  };
}

/** Finds the target's Access pieces (nothing when Zero Trust is off: then none can exist). */
export async function findAccessPieces(api: CfApi, target: DeployTarget): Promise<AccessPieces> {
  const names = adminAccessNames(target);
  const org = await readOrganization(api);
  const none = { apps: [], staffPolicies: [], cliPolicies: [], tokens: [] };
  if (org.kind !== "on") {
    return { org, ...none, ...(org.kind === "off" ? null : { error: org.detail }) };
  }
  const apps = await listAll(api, accountPath(api, "/apps"), { name: names.application });
  const policies = await listAll(api, accountPath(api, "/policies"));
  const tokens = await listAll(api, accountPath(api, "/service_tokens"), {
    name: names.serviceToken,
  });
  for (const [label, listed] of [
    ["applications", apps],
    ["policies", policies],
    ["service tokens", tokens],
  ] as const) {
    if ("error" in listed) {
      return { org, ...none, error: `Access ${label}: ${listed.error}` };
    }
  }
  const all = (listed: typeof apps) => ("items" in listed ? listed.items : []);
  const allPolicies = all(policies).map(readPolicy);
  return {
    org,
    apps: all(apps)
      .map(readApp)
      .filter((app) => app.name === names.application),
    staffPolicies: allPolicies.filter((p) => p.name === names.staffPolicy),
    cliPolicies: allPolicies.filter((p) => p.name === names.cliPolicy),
    tokens: all(tokens)
      .map(readToken)
      .filter((token) => token.name === names.serviceToken),
  };
}

/** What `ensureAccess` set up: the Worker values, and a new token secret for the vault (if any). */
export interface AccessSetUp {
  readonly ok: true;
  readonly teamDomain: string;
  readonly aud: string;
  readonly clientId: string;
  /** A new client secret (created or rotated): it goes to the vault. Null when the vault's still works. */
  readonly newSecret: string | null;
  /** Something was created or replaced: the Worker values must be put again. */
  readonly changed: boolean;
}

export interface EnsureAccessInput {
  /** The target's ADMIN_EMAILS, lower-cased. */
  readonly adminEmails: ReadonlyArray<string>;
  /** The vault's copy of the service token, if any. */
  readonly vault: { readonly clientId: string; readonly clientSecret: string };
  readonly say: (line: string) => void;
  readonly now?: Date;
}

type Ensured<T> = { ok: true; value: T } | { ok: false; problem: string };

/** One piece by exact name: created when missing, else updated to what it should be. */
async function upsert<Body extends { readonly name: string }>(
  api: CfApi,
  label: string,
  path: string,
  found: ReadonlyArray<{ id: string }>,
  body: Body,
  say: (line: string) => void,
): Promise<Ensured<unknown>> {
  if (found.length > 1) {
    return {
      ok: false,
      problem: `${found.length} Access ${label}s are named "${body.name}" (${found.map((f) => f.id).join(", ")}): delete the stray one in the Cloudflare dashboard (Zero Trust → Access) first.`,
    };
  }
  const [one] = found;
  const res = one
    ? await api.request("PUT", `${path}/${encodeURIComponent(one.id)}`, { body })
    : await api.request("POST", path, { body });
  if (!res.ok) {
    const step =
      res.status === 401 || res.status === 403 ? `\n${ACCESS_DASHBOARD_STEPS.permissions}` : "";
    return {
      ok: false,
      problem: `Cloudflare would not ${one ? "update" : "create"} the Access ${label} "${body.name}" (${httpDetail(res)}).${step}`,
    };
  }
  say(`ok   ${one ? "updated" : "created"} the Access ${label} "${body.name}"`);
  return { ok: true, value: res.result };
}

/** The account's One-time PIN login method, added when it's missing (it stays: the account's). */
async function ensureOneTimePin(api: CfApi, say: (line: string) => void): Promise<Ensured<string>> {
  const listed = await listAll(api, accountPath(api, "/identity_providers"));
  if ("error" in listed) {
    const step = /HTTP 40[13]/.test(listed.error) ? `\n${ACCESS_DASHBOARD_STEPS.permissions}` : "";
    return {
      ok: false,
      problem: `Could not read the Zero Trust login methods (${listed.error}).${step}`,
    };
  }
  const existing = listed.items.find((idp) => str(idp, "type") === "onetimepin");
  if (existing) {
    say("ok   One-time PIN is a login method");
    return { ok: true, value: str(existing, "id") };
  }
  const res = await api.request("POST", accountPath(api, "/identity_providers"), {
    body: { name: "One-time PIN", type: "onetimepin", config: {} },
  });
  const id = str(res.result, "id");
  if (!res.ok || !id) {
    return {
      ok: false,
      problem: `One-time PIN is not a login method yet, and Cloudflare would not add it (${httpDetail(res)}).\n${ACCESS_DASHBOARD_STEPS.oneTimePin}`,
    };
  }
  say("ok   added One-time PIN as a login method");
  return { ok: true, value: id };
}

/**
 * The service token: kept when the vault holds its secret, rotated when it doesn't (a secret can't
 * be read back), created when missing; renewed when it ends within SERVICE_TOKEN_WARN_DAYS.
 */
async function ensureToken(
  api: CfApi,
  name: string,
  found: ReadonlyArray<AccessToken>,
  input: EnsureAccessInput,
): Promise<Ensured<{ id: string; clientId: string; newSecret: string | null; created: boolean }>> {
  const path = accountPath(api, "/service_tokens");
  if (found.length > 1) {
    return {
      ok: false,
      problem: `${found.length} service tokens are named "${name}": delete the stray one in the Cloudflare dashboard (Zero Trust → Access → Service credentials) first.`,
    };
  }
  const [token] = found;
  const refused = (what: string, res: { status: number; errors: string }) => ({
    ok: false as const,
    problem: `Cloudflare would not ${what} the service token "${name}" (${httpDetail(res)}).${res.status === 401 || res.status === 403 ? `\n${ACCESS_DASHBOARD_STEPS.permissions}` : ""}`,
  });
  if (!token) {
    const res = await api.request("POST", path, {
      body: { name, duration: SERVICE_TOKEN_DURATION },
    });
    const clientId = str(res.result, "client_id");
    const secret = str(res.result, "client_secret");
    const id = str(res.result, "id");
    if (!res.ok || !clientId || !secret || !id) {
      return refused("create", res);
    }
    input.say(`ok   created the service token "${name}" (one year)`);
    return { ok: true, value: { id, clientId, newSecret: secret, created: true } };
  }
  let newSecret: string | null = null;
  if (token.clientId !== input.vault.clientId || !input.vault.clientSecret) {
    // The vault lost the secret (or holds another token's): a new secret, same token and client id.
    const res = await api.request("POST", `${path}/${encodeURIComponent(token.id)}/rotate`);
    newSecret = str(res.result, "client_secret") || null;
    if (!res.ok || !newSecret) {
      return refused("rotate", res);
    }
    input.say(`ok   rotated the service token "${name}" (the vault had no secret for it)`);
  } else {
    input.say(`ok   service token "${name}" kept (the vault holds its secret)`);
  }
  const now = (input.now ?? new Date()).getTime();
  const ends = Date.parse(token.expiresAt);
  if (Number.isFinite(ends) && ends - now < SERVICE_TOKEN_WARN_DAYS * DAY_MS) {
    const res = await api.request("POST", `${path}/${encodeURIComponent(token.id)}/refresh`);
    if (!res.ok) {
      return refused("renew", res);
    }
    input.say(`ok   renewed the service token "${name}" for another year`);
  }
  return {
    ok: true,
    value: { id: token.id, clientId: token.clientId, newSecret, created: false },
  };
}

/**
 * Sets the target's Access pieces up, each by exact name and idempotent: the login method, the
 * service token, both policies, then the application (Access stands in front of the covered paths
 * from here on). The Worker values come after, from cli/setup-access.ts.
 */
export async function ensureAccess(
  api: CfApi,
  target: DeployTarget,
  input: EnsureAccessInput,
): Promise<AccessSetUp | { ok: false; problem: string }> {
  const names = adminAccessNames(target);
  if (input.adminEmails.length === 0) {
    return { ok: false, problem: "ADMIN_EMAILS is empty: the staff policy would let nobody in." };
  }
  const pieces = await findAccessPieces(api, target);
  const orgProblem = organizationProblem(pieces.org);
  if (orgProblem || pieces.org.kind !== "on") {
    return { ok: false, problem: orgProblem ?? "Zero Trust is not on." };
  }
  if (pieces.error) {
    const step = /HTTP 40[13]/.test(pieces.error) ? `\n${ACCESS_DASHBOARD_STEPS.permissions}` : "";
    return { ok: false, problem: `Could not read ${pieces.error}.${step}` };
  }
  input.say(`ok   Zero Trust is on (team ${new URL(pieces.org.teamDomain).host})`);

  const otp = await ensureOneTimePin(api, input.say);
  if (!otp.ok) {
    return otp;
  }
  const token = await ensureToken(api, names.serviceToken, pieces.tokens, input);
  if (!token.ok) {
    return token;
  }
  const policies = accountPath(api, "/policies");
  const staff = await upsert(
    api,
    "policy",
    policies,
    pieces.staffPolicies,
    {
      name: names.staffPolicy,
      decision: "allow",
      include: input.adminEmails.map((email) => ({ email: { email } })),
      require: [{ login_method: { id: otp.value } }],
      exclude: [],
    },
    input.say,
  );
  if (!staff.ok) {
    return staff;
  }
  const cli = await upsert(
    api,
    "policy",
    policies,
    pieces.cliPolicies,
    {
      name: names.cliPolicy,
      decision: "non_identity",
      include: [{ service_token: { token_id: token.value.id } }],
      require: [],
      exclude: [],
    },
    input.say,
  );
  if (!cli.ok) {
    return cli;
  }
  const staffId = str(staff.value, "id") || pieces.staffPolicies[0]?.id || "";
  const cliId = str(cli.value, "id") || pieces.cliPolicies[0]?.id || "";
  const app = await upsert(
    api,
    "application",
    accountPath(api, "/apps"),
    pieces.apps,
    {
      type: "self_hosted",
      name: names.application,
      domain: `${target.host}/admin`,
      destinations: adminAccessDestinations(target),
      session_duration: ACCESS_SESSION_DURATION,
      allowed_idps: [otp.value],
      auto_redirect_to_identity: true,
      app_launcher_visible: false,
      policies: [
        { id: staffId, precedence: 1 },
        { id: cliId, precedence: 2 },
      ],
    },
    input.say,
  );
  if (!app.ok) {
    return app;
  }
  const aud = str(app.value, "aud") || pieces.apps[0]?.aud || "";
  if (!aud) {
    return {
      ok: false,
      problem: `Cloudflare did not say the Access application's audience tag: look it up under Zero Trust → Access → Applications → ${names.application}.`,
    };
  }
  return {
    ok: true,
    teamDomain: pieces.org.teamDomain,
    aud,
    clientId: token.value.clientId,
    newSecret: token.value.newSecret,
    changed: token.value.created || pieces.apps.length === 0,
  };
}

/**
 * Deletes the target's Access pieces, the application first (so nothing points at the policies),
 * then both policies, then the service token (no policy names it any more). Safe to run again:
 * what is already gone is reported as gone. The login method stays (the account's).
 */
export async function removeAccessPieces(
  api: CfApi,
  target: DeployTarget,
  say: (line: string) => void,
): Promise<Array<StepReport>> {
  const names = adminAccessNames(target);
  const steps: Array<StepReport> = [];
  const report = (step: StepReport) => {
    steps.push(step);
    const mark = { removed: "ok  ", gone: "--  ", kept: "--  ", failed: "FAIL" }[step.outcome];
    say(`${mark} ${step.what}: ${step.detail}`);
  };
  const pieces = await findAccessPieces(api, target);
  if (pieces.org.kind === "off") {
    report({
      what: "Cloudflare Access",
      outcome: "gone",
      detail: "Zero Trust is not on, so nothing of it is there",
    });
    return steps;
  }
  if (pieces.error) {
    report({ what: "Cloudflare Access", outcome: "failed", detail: pieces.error });
    return steps;
  }
  const remove = async (what: string, path: string, items: ReadonlyArray<{ id: string }>) => {
    if (items.length === 0) {
      report({ what, outcome: "gone", detail: "not in Cloudflare" });
      return;
    }
    for (const item of items) {
      const res = await api.request("DELETE", `${path}/${encodeURIComponent(item.id)}`);
      const ok = res.ok || res.status === 404;
      report({
        what,
        outcome: ok ? "removed" : "failed",
        detail: ok ? `deleted ${item.id}` : httpDetail(res),
      });
    }
  };
  await remove(`Access application "${names.application}"`, accountPath(api, "/apps"), pieces.apps);
  await remove(
    `Access policy "${names.staffPolicy}"`,
    accountPath(api, "/policies"),
    pieces.staffPolicies,
  );
  await remove(
    `Access policy "${names.cliPolicy}"`,
    accountPath(api, "/policies"),
    pieces.cliPolicies,
  );
  await remove(
    `service token "${names.serviceToken}"`,
    accountPath(api, "/service_tokens"),
    pieces.tokens,
  );
  return steps;
}

/** Everything of the target's Access still in Cloudflare (the nothing-left check). */
export async function accessLeftovers(api: CfApi, target: DeployTarget): Promise<Array<Leftover>> {
  const names = adminAccessNames(target);
  const pieces = await findAccessPieces(api, target);
  if (pieces.org.kind === "no-permission") {
    // Listed, not counted: `bun run setup access` needs these permissions to make anything, so it
    // has made nothing with this token unless they were taken away since.
    return [
      {
        where: "Cloudflare",
        what: `Access pieces of ${target.worker} (couldn't check: the token has no Access permissions, ${pieces.org.detail}; \`bun run setup access\` can't have made any without them)`,
        expected: true,
      },
    ];
  }
  if (pieces.error) {
    return [
      {
        where: "Cloudflare",
        what: `Access pieces of ${target.worker} (couldn't check: ${pieces.error})`,
      },
    ];
  }
  return [
    ...pieces.apps.map((a) => `Access application ${names.application} (${a.id})`),
    ...pieces.staffPolicies.map((p) => `Access policy ${names.staffPolicy} (${p.id})`),
    ...pieces.cliPolicies.map((p) => `Access policy ${names.cliPolicy} (${p.id})`),
    ...pieces.tokens.map((t) => `service token ${names.serviceToken} (${t.id})`),
  ].map((what) => ({ where: "Cloudflare" as const, what }));
}

/** What `bun run doctor` says about the Cloudflare side: problems first, else the facts. */
export function accessCloudReport(
  pieces: AccessPieces,
  target: DeployTarget,
  adminEmails: ReadonlyArray<string>,
  now = new Date(),
): { problems: Array<string>; facts: Array<string>; present: boolean } {
  const names = adminAccessNames(target);
  const present =
    pieces.apps.length +
      pieces.staffPolicies.length +
      pieces.cliPolicies.length +
      pieces.tokens.length >
    0;
  if (pieces.org.kind !== "on") {
    return {
      problems: pieces.org.kind === "off" ? [] : [`couldn't read Access (${pieces.org.detail})`],
      facts: pieces.org.kind === "off" ? ["Zero Trust is not on"] : [],
      present,
    };
  }
  if (pieces.error) {
    return { problems: [`couldn't read ${pieces.error}`], facts: [], present };
  }
  const problems: Array<string> = [];
  const facts: Array<string> = [];
  const [app] = pieces.apps;
  const [staff] = pieces.staffPolicies;
  const [cli] = pieces.cliPolicies;
  const [token] = pieces.tokens;
  if (!app) {
    problems.push(`no Access application "${names.application}"`);
  } else {
    const missing = adminAccessDestinations(target)
      .map((d) => d.uri)
      .filter((uri) => !app.uris.includes(uri));
    if (missing.length > 0) {
      problems.push(`the application doesn't cover ${missing.join(", ")}`);
    }
    if ((staff && !app.policyIds.includes(staff.id)) || (cli && !app.policyIds.includes(cli.id))) {
      problems.push("the application doesn't use both policies");
    }
  }
  if (!staff) {
    problems.push(`no Access policy "${names.staffPolicy}"`);
  } else {
    const want = [...new Set(adminEmails.map((e) => e.toLowerCase()))].sort();
    const have = [...new Set(staff.emails.map((e) => e.toLowerCase()))].sort();
    if (want.join(",") !== have.join(",")) {
      // Remy ID's staff: ADMIN_EMAILS plus the staff added in /admin/users (cli/staff-emails.ts).
      const missing = want.filter((e) => !have.includes(e));
      const extra = have.filter((e) => !want.includes(e));
      const detail = [
        ...(missing.length > 0 ? [`not let in: ${missing.join(", ")}`] : []),
        ...(extra.length > 0 ? [`no longer staff: ${extra.join(", ")}`] : []),
      ].join("; ");
      problems.push(`the staff policy's emails differ from Remy ID's staff (${detail})`);
    }
  }
  if (!cli) {
    problems.push(`no Access policy "${names.cliPolicy}"`);
  } else if (token && !cli.tokenIds.includes(token.id)) {
    problems.push("the CLI policy doesn't name the service token");
  }
  if (!token) {
    problems.push(`no service token "${names.serviceToken}"`);
  } else {
    const ends = Date.parse(token.expiresAt);
    if (Number.isFinite(ends)) {
      const days = Math.floor((ends - now.getTime()) / DAY_MS);
      const date = new Date(ends).toISOString().slice(0, 10);
      if (days < SERVICE_TOKEN_WARN_DAYS) {
        problems.push(
          days < 0
            ? `the service token ended on ${date}`
            : `the service token ends on ${date} (in ${days} days)`,
        );
      } else {
        facts.push(`service token ends ${date}`);
      }
    }
  }
  if (problems.length === 0) {
    facts.unshift(`team ${new URL(pieces.org.teamDomain).host}`);
  }
  return { problems, facts, present };
}

// ── The edge's answer: the setup item's proof and smoke ask covered paths without a token. ──

/** How a request without a token is answered: sent to Access's sign-in, refused, or let through. */
export type EdgeAnswer = "access" | "refused" | "open" | "unreachable";

/** Reads one answer: a redirect to `*.cloudflareaccess.com` is Access; 401/403 a refusal. */
export function edgeAnswer(status: number, location: string | null): EdgeAnswer {
  if (status >= 300 && status < 400 && location) {
    const host = URL.canParse(location) ? new URL(location).hostname : "";
    return host.endsWith(".cloudflareaccess.com") ? "access" : "open";
  }
  return status === 401 || status === 403 ? "refused" : "open";
}

/** Asks for the page at `url` without any Access credential, following no redirect. */
export async function askEdge(url: string): Promise<EdgeAnswer> {
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return edgeAnswer(res.status, res.headers.get("location"));
  } catch {
    return "unreachable";
  }
}

/**
 * How the edge answers `setup.status` called through the typed client without the service token:
 * anyone may call it, so only Access (or the Worker's Access check) refuses it. The client's own
 * request is read before oRPC decodes the answer.
 */
export async function askStaffCall(origin: string): Promise<EdgeAnswer> {
  let answer: EdgeAnswer = "unreachable";
  const client = createRpcClient(origin, {
    fetch: async (url, init) => {
      const res = await fetch(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      answer = edgeAnswer(res.status, res.headers.get("location"));
      return res;
    },
  });
  await client.setup.status({}).catch(() => null);
  return answer;
}
