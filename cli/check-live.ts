// Live smoke test for remy-id (`bun run smoke`, after every deploy): /health and its deep checks
// (/health?deep=1: D1, KV, email, queues, signing keys, the installed release), OIDC discovery, the
// public config, pages, the typed oRPC client, the closed doors (provider ID-token sign-in,
// Better Auth's own account endpoints, account procedures without a session) and the MCP lock.
// On the target the runner picked (`bun run smoke -- --target staging`; cli/target.ts); REMY_ID_URL
// points it at a local dev server instead.
//
// With Cloudflare Access in front of the staff paths (`bun run setup access`), the staff checks
// need the target's service token: `bun run deploy` and the walk run smoke with the vault, so they
// send it (cli/_lib.ts accessHeaders). `bun run smoke` alone runs without the vault: it then checks
// that the staff paths are behind Access and skips the checks only staff can make.
import { z } from "zod";
import {
  DEEP_HEALTH_PATH,
  DeepHealthSchema,
  deepChecksComplete,
} from "../src/lib/deep-health-spec";
import { MCP_TOOL_NAMES } from "../src/lib/mcp-tools";
import { createRpcClient } from "../src/lib/rpc-client";
import { accessHeaders, cliSite, isDeployedTarget, remyIdOrigin, say } from "./_lib";
import { readLiveConfig } from "./live-config";
import { askEdge, askStaffCall } from "./admin-access";
import { answerHelpOrVersion } from "./remy-id-commands";

if (answerHelpOrVersion("smoke", process.argv.slice(2))) {
  process.exit(0);
}

const base = remyIdOrigin();
say(`Smoke: ${base}`);

const OidcMetadataSchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: z.string().min(1),
});

/** RFC 9728 OAuth protected resource metadata. */
const ProtectedResourceSchema = z.object({
  resource: z.string().min(1),
  authorization_servers: z.array(z.string()).min(1),
});

/** Parses a JSON response body, throwing `<what>: <body>` when it does not match the schema. */
async function readJson<T>(res: Response, schema: z.ZodType<T>, what: string): Promise<T> {
  const body: unknown = await res.json();
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new Error(`${what}: ${JSON.stringify(body)}`);
  }
  return parsed.data;
}

const healthRes = await fetch(`${base}/health`);
if (!healthRes.ok) {
  throw new Error(`/health failed: ${healthRes.status} ${await healthRes.text()}`);
}
say(`OK /health: ${JSON.stringify(await healthRes.json())}`);

const oidcRes = await fetch(`${base}/.well-known/openid-configuration`);
if (!oidcRes.ok) {
  throw new Error(`/.well-known/openid-configuration failed: ${oidcRes.status}`);
}
const oidc = await readJson(oidcRes, OidcMetadataSchema, "Invalid OIDC metadata");
say(`OK OIDC issuer: ${oidc.issuer}`);

const live = await readLiveConfig(base);
if (!live.ok) {
  throw new Error(`public.config failed: ${live.problem}`);
}
const cfg = live.config;
say(`OK public.config turnstile: ${cfg.turnstileSiteKey ? "enabled" : "disabled"}`);
// Older deploys don't report it; they always had email codes on.
say(`OK public.config email codes: ${cfg.emailOtpEnabled === false ? "turned off" : "enabled"}`);
say(`OK public.config google: ${cfg.googleEnabled ? "enabled" : "disabled"}`);
say(`OK public.config apple: ${cfg.appleEnabled ? "enabled" : "disabled"}`);

/** `{ code }` of a JSON error body, or null. */
async function errorCode(res: Response): Promise<string | null> {
  const body: unknown = await res.json().catch(() => null);
  return typeof body === "object" &&
    body !== null &&
    "code" in body &&
    typeof body.code === "string"
    ? body.code
    : null;
}

/**
 * Runs a check that depends on the newest deploy: Cloudflare takes a few seconds to roll a version out to every
 * edge location, so a check run right after `void deploy` may still reach the old one. Retries for up to 30s.
 */
async function eventually(check: () => Promise<string | null>): Promise<void> {
  const attempts = 7;
  for (let attempt = 1; ; attempt++) {
    const failure = await check();
    if (failure === null) {
      return;
    }
    if (attempt === attempts) {
      throw new Error(failure);
    }
    await Bun.sleep(5000);
  }
}

// Each part the Worker needs answers (src/lib/deep-health.ts); a failed part fails smoke, a warning
// is shown. Limited per IP (10 a minute): a 429 means another check from here used them up.
await eventually(async () => {
  const deepRes = await fetch(`${base}${DEEP_HEALTH_PATH}`);
  if (deepRes.status === 429) {
    say(`warn ${DEEP_HEALTH_PATH}: rate limited from this address; not checked this time`);
    return null;
  }
  const parsed = DeepHealthSchema.safeParse(await deepRes.json().catch(() => null));
  if (!parsed.success || !deepChecksComplete(parsed.data.checks)) {
    return `${DEEP_HEALTH_PATH} must answer every deep check (got HTTP ${deepRes.status}): an older deploy may still be serving`;
  }
  const failed = parsed.data.checks.filter((check) => check.status === "fail");
  if (failed.length > 0) {
    return `${DEEP_HEALTH_PATH} failed: ${failed.map((check) => `${check.id}: ${check.detail}`).join("; ")}`;
  }
  for (const check of parsed.data.checks.filter((c) => c.status === "warn")) {
    say(`warn ${DEEP_HEALTH_PATH} ${check.id}: ${check.detail}`);
  }
  say(
    `OK ${DEEP_HEALTH_PATH}: ${parsed.data.checks.map((check) => `${check.id} ${check.status} ${check.ms}ms`).join(", ")}`,
  );
  return null;
});

// Signing in with a posted provider ID token skips the nonce, Turnstile and the audit log: closed.
if (cfg.googleEnabled) {
  await eventually(async () => {
    const idTokenRes = await fetch(`${base}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ provider: "google", idToken: { token: "a.b.c" } }),
    });
    const code = await errorCode(idTokenRes);
    return idTokenRes.status === 404 && code === "ID_TOKEN_NOT_SUPPORTED"
      ? null
      : `POST /api/auth/sign-in/social with an idToken must be 404 ID_TOKEN_NOT_SUPPORTED (got ${idTokenRes.status} ${code})`;
  });
  say("OK Google ID-token sign-in closed (404 ID_TOKEN_NOT_SUPPORTED)");
}

// /account works through oRPC account.* only: Better Auth's own account endpoints are closed.
const updateUserRes = await fetch(`${base}/api/auth/update-user`, {
  method: "POST",
  headers: { "content-type": "application/json", origin: base },
  body: JSON.stringify({ name: "smoke" }),
});
if (updateUserRes.status !== 404) {
  throw new Error(`/api/auth/update-user must be closed (404), got ${updateUserRes.status}`);
}
say("OK /api/auth/update-user closed (404)");

// Apps are registered through clients.register only: Better Auth's own client endpoints are closed
// (open, they let any signed-in session make an OAuth client of its own).
for (const path of ["/api/auth/oauth2/create-client", "/api/auth/oauth2/get-clients"]) {
  const res = await fetch(`${base}${path}`, {
    method: path.endsWith("create-client") ? "POST" : "GET",
    headers: { "content-type": "application/json", origin: base },
    body: path.endsWith("create-client") ? "{}" : undefined,
  });
  if (res.status !== 404) {
    throw new Error(`${path} must be closed (404), got ${res.status}`);
  }
}
say("OK Better Auth's client endpoints closed (404)");

// Cloudflare Access: is it in front of the staff paths, and does this run hold the service token?
const serviceToken = accessHeaders(base);
const behindAccess = isDeployedTarget(base) && (await askEdge(`${base}/admin`)) === "access";
const staffChecks = !behindAccess || Object.keys(serviceToken).length > 0;
if (behindAccess) {
  const call = await askStaffCall(base);
  if (call !== "access" && call !== "refused") {
    throw new Error(
      `/admin is behind Cloudflare Access, but a staff call without a token answered "${call}"`,
    );
  }
  say("OK /admin and the staff procedures are behind Cloudflare Access");
  say(
    staffChecks
      ? "OK this run sends the target's service token"
      : "--   staff checks skipped: no service token in this run (bun run deploy runs smoke with it)",
  );
}

const routes = [
  "/sign-in",
  "/account",
  ...(staffChecks
    ? ["/admin/clients", "/admin/users", "/admin/audit", "/admin/keys", "/admin/setup"]
    : []),
  "/brand/tokens.css",
  "/brand/logo.svg",
  "/favicon.svg",
];
for (const path of routes) {
  const res = await fetch(`${base}${path}`, {
    headers: path.startsWith("/admin") ? serviceToken : {},
  });
  if (!res.ok) {
    throw new Error(`${path} failed: ${res.status}`);
  }
  say(`OK ${path}: ${res.status}`);
}

// Exercise the real typed oRPC browser client (not raw fetch) so RPCLink mismatches fail smoke tests.
const rpcClient = createRpcClient(base, { headers: serviceToken });

// Account procedures need a browser session: no session, no answer.
const sessionsProblem = await refusal(rpcClient.account.sessions.list({}));
if (sessionsProblem !== "UNAUTHORIZED") {
  throw new Error(
    `account.sessions.list without a session must be UNAUTHORIZED (got ${sessionsProblem})`,
  );
}
say("OK oRPC account.sessions.list refuses a caller with no session (UNAUTHORIZED)");

if (staffChecks) {
  await staffSmoke();
}

/** The checks that call staff procedures (behind Access, they need the service token). */
async function staffSmoke() {
  const status = await rpcClient.setup.status({});
  say(
    `OK oRPC rpc.setup.status providers: ${status.providers
      .map((p) => {
        const baseLabel =
          p.missingKeys.length > 0 && p.state === "partial"
            ? `${p.id}=${p.state}(missing:${p.missingKeys.join("+")})`
            : `${p.id}=${p.state}`;
        return p.hint ? `${baseLabel}[${p.hint}]` : baseLabel;
      })
      .join(", ")}`,
  );
  say(
    `OK Progress: required ${status.progress.requiredCompleted}/${status.progress.requiredTotal} ready · optional social ${status.progress.optionalCompleted}/${status.progress.optionalTotal} enabled`,
  );
  // Admin procedures refuse a caller with no credential.
  const clientsProblem = await refusal(rpcClient.clients.list({}));
  if (clientsProblem !== "UNAUTHORIZED") {
    throw new Error(
      `clients.list without a credential must be UNAUTHORIZED (got ${clientsProblem})`,
    );
  }
  say("OK oRPC clients.list refuses a caller with no credential (UNAUTHORIZED)");

  // The live MCP tools are exactly the ones this checkout derives from the contract.
  const liveTools = [...status.mcp.tools].sort().join(" ");
  const expectedTools = [...MCP_TOOL_NAMES].sort().join(" ");
  if (liveTools !== expectedTools) {
    throw new Error(
      `MCP tools differ from the contract: live "${liveTools}", expected "${expectedTools}"`,
    );
  }
  say(`OK MCP tools match the contract (${MCP_TOOL_NAMES.length})`);

  for (const item of status.readiness) {
    say(`   [${item.done ? "x" : " "}] (${item.tier}) ${item.label} — ${item.detail}`);
  }
  if (status.nextAction) {
    say(`   Next: ${status.nextAction.title} -> ${status.nextAction.command}`);
  }
}

/** The oRPC error code a call fails with, or "answered". */
async function refusal(call: Promise<unknown>): Promise<string> {
  return call.then(
    () => "answered",
    (error: unknown) =>
      typeof error === "object" && error !== null && "code" in error ? String(error.code) : "error",
  );
}

// Verify RFC 9728 OAuth protected resource metadata and that /api/mcp rejects unauthenticated calls.
const prmRes = await fetch(`${base}/.well-known/oauth-protected-resource`);
if (!prmRes.ok) {
  throw new Error(`/.well-known/oauth-protected-resource failed: ${prmRes.status}`);
}
const prm = await readJson(prmRes, ProtectedResourceSchema, "Invalid protected resource metadata");
// A deployed target names its own /api/mcp and issuer (staging's on staging, never production's).
const site = cliSite();
if (isDeployedTarget(base)) {
  if (prm.resource !== site.mcpUrl || prm.authorization_servers[0] !== site.issuer) {
    throw new Error(
      `/.well-known/oauth-protected-resource names ${prm.resource} (issuer ${prm.authorization_servers[0]}), not ${site.target.name}'s ${site.mcpUrl} (issuer ${site.issuer})`,
    );
  }
}
say(`OK /.well-known/oauth-protected-resource: ${prm.resource}`);

const mcpRes = await fetch(`${base}/api/mcp`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  }),
});
if (mcpRes.status !== 401) {
  throw new Error(`/api/mcp must return 401 when unauthenticated (got: ${mcpRes.status})`);
}
const wwwAuth = mcpRes.headers.get("www-authenticate") ?? "";
if (!wwwAuth.includes("resource_metadata=")) {
  throw new Error(`/api/mcp 401 missing WWW-Authenticate resource_metadata header: ${wwwAuth}`);
}
if (isDeployedTarget(base) && !wwwAuth.includes(`resource_metadata="${site.mcpMetadataUrl}"`)) {
  throw new Error(`/api/mcp 401 must point at ${site.mcpMetadataUrl}: ${wwwAuth}`);
}
if (!wwwAuth.includes("scope=")) {
  throw new Error(`/api/mcp 401 must name the scopes to ask for (scope=): ${wwwAuth}`);
}
say("OK /api/mcp locked down (401 + WWW-Authenticate OAuth challenge with scope=)");
