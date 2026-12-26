// `bun run status [-- --target <name>] [-- --url <https://...>]`
// `remy-id status [--target <name>] [--url <https://...>]`
//
// ONE live health & security check for any Remy ID instance (needs no secrets):
//   - /health (version & commit) and public pages (/sign-in, /consent, /account, /docs)
//   - OIDC discovery & Ed25519 JWKS
//   - default-deny on /api/mcp (RFC 9728), /admin, admin oRPC procedures, and POST /api/clients
//   - forged bearer token rejection
//   - enforced HTTP security headers (HSTS, nonce CSP, X-Frame-Options, nosniff, Permissions-Policy)
//   - Cloudflare Turnstile presence on /sign-in
import { z } from "zod";
import { REST_FACE } from "../server/lib/admin/rest-face-spec";
import { createRpcClient } from "../server/lib/shared/rpc-client";

function flagValue(flag: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === flag) {
      return args[i + 1];
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

const say = (line: string) => {
  process.stdout.write(`${line}\n`);
};

const explicitUrl = flagValue("--url");
if (process.argv.slice(2).some((arg) => arg === "--help" || arg === "-h")) {
  const { cliCommand } = await import("./lib/runtime");
  say(cliCommand("Usage: bun run status -- [--url <origin>] [--target <name>]"));
  say("");
  say("Checks a live Remy ID target from outside (needs no secrets): /health, public pages, OIDC");
  say("discovery, Ed25519 JWKS, default-deny on MCP/Admin/oRPC/REST, forged-token rejection,");
  say("enforced HTTP security headers, and Turnstile on /sign-in.");
  say("");
  say("Options:");
  say("  --url <origin>         check any Remy ID URL directly (no instance file required)");
  say("  --target <name>        target from remy-id.instance.json (production or staging)");
  say("  --help, --version");
  process.exit(0);
}
if (!explicitUrl) {
  const { answerHelpOrVersion } = await import("./lib/remy-id-commands");
  if (answerHelpOrVersion("status", process.argv.slice(2))) {
    process.exit(0);
  }
}

const HealthSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  commit: z.string().nullable().optional(),
});

const DiscoverySchema = z.object({
  issuer: z.string().min(1),
  jwks_uri: z.string().min(1),
});

const JwksSchema = z.object({
  keys: z.array(z.object({ kty: z.string() })),
});

const rawUrl = explicitUrl ?? (await import("./lib/_lib")).cliSite().origin;
const baseUrl = rawUrl.replace(/\/+$/, "");
const rpc = createRpcClient(baseUrl);

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail: string): void {
  if (ok) {
    passed++;
    say(`  PASS  ${name} (${detail})`);
  } else {
    failed++;
    say(`  FAIL  ${name} (${detail})`);
  }
}

async function refusalCode(call: Promise<unknown>): Promise<string> {
  return call.then(
    () => "ALLOWED",
    (error: unknown) =>
      typeof error === "object" && error !== null && "code" in error ? String(error.code) : "ERROR",
  );
}

say(`Checking Remy ID at ${baseUrl}\n`);

// 1. Health & public pages
{
  const res = await fetch(`${baseUrl}/health`, { redirect: "manual" });
  const parsed = res.ok ? HealthSchema.safeParse(await res.json()) : null;
  check(
    "GET /health responds 200",
    res.status === 200 && Boolean(parsed?.success && parsed.data.ok),
    parsed?.success
      ? `v${parsed.data.version}${parsed.data.commit ? ` (${parsed.data.commit})` : ""}`
      : `HTTP ${res.status}`,
  );
}

for (const [path, expected] of [
  ["/sign-in", 200],
  ["/consent", 200],
  ["/account", 302],
  ["/docs", 200],
] as const) {
  const res = await fetch(`${baseUrl}${path}`, { redirect: "manual" });
  check(`GET ${path} responds ${expected}`, res.status === expected, `HTTP ${res.status}`);
}

// 2. OIDC discovery + Ed25519 JWKS
{
  const disc = await fetch(`${baseUrl}/.well-known/openid-configuration`, { redirect: "manual" });
  const parsedDisc = disc.ok ? DiscoverySchema.safeParse(await disc.json()) : null;
  check(
    "OIDC discovery publishes issuer & jwks_uri",
    disc.status === 200 && Boolean(parsedDisc?.success),
    `HTTP ${disc.status} (${parsedDisc?.success ? parsedDisc.data.issuer : "missing"})`,
  );

  const jwks = await fetch(`${baseUrl}/api/auth/jwks`, { redirect: "manual" });
  const parsedJwks = jwks.ok ? JwksSchema.safeParse(await jwks.json()) : null;
  const hasOkp = parsedJwks?.success ? parsedJwks.data.keys.some((k) => k.kty === "OKP") : false;
  check(
    "JWKS publishes Ed25519 (OKP) signing keys",
    jwks.status === 200 && hasOkp,
    `HTTP ${jwks.status} (${parsedJwks?.success ? parsedJwks.data.keys.length : 0} keys)`,
  );
}

// 3. Unauthenticated MCP denied with RFC 9728 WWW-Authenticate + forged token rejected
{
  const res = await fetch(`${baseUrl}/api/mcp`, { redirect: "manual" });
  const wwwAuth = res.headers.get("www-authenticate") ?? "";
  check(
    "Unauthenticated GET /api/mcp denied with RFC 9728 metadata",
    res.status === 401 && wwwAuth.includes("resource_metadata="),
    `HTTP ${res.status}`,
  );

  const forged = await fetch(`${baseUrl}/api/mcp`, {
    headers: { Authorization: "Bearer forged.jwt.token" },
    redirect: "manual",
  });
  check("Forged bearer token on /api/mcp rejected", forged.status === 401, `HTTP ${forged.status}`);
}

// 4. Unauthenticated /admin redirects to /sign-in
{
  const res = await fetch(`${baseUrl}/admin`, { redirect: "manual" });
  const loc = res.headers.get("location") ?? "";
  check(
    "Unauthenticated GET /admin redirects to /sign-in",
    res.status === 302 && loc.includes("/sign-in"),
    `HTTP ${res.status} -> ${loc}`,
  );
}

// 5. Unauthenticated admin oRPC procedures denied (default-deny, including setup.status)
for (const [name, invoke] of [
  ["setup.status", () => rpc.setup.status({})],
  ["clients.list", () => rpc.clients.list({})],
  ["users.list", () => rpc.users.list({})],
  ["audit.list", () => rpc.audit.list({})],
  ["keys.list", () => rpc.keys.list({})],
] as const) {
  const code = await refusalCode(invoke());
  check(
    `Unauthenticated oRPC ${name} denied`,
    code === "UNAUTHORIZED" || code === "FORBIDDEN",
    code,
  );
}

// 6. Unauthenticated legacy REST face (POST /api/clients) denied
{
  const path = REST_FACE[0].path;
  if (path) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "attacker" }),
      redirect: "manual",
    });
    check(
      `Unauthenticated POST ${path} denied`,
      res.status === 401 || res.status === 403,
      `HTTP ${res.status}`,
    );
  }
}

// 7. Enforced HTTP security headers + Turnstile on /sign-in
{
  const res = await fetch(`${baseUrl}/sign-in`, { redirect: "manual" });
  const html = await res.text();
  const hsts = res.headers.get("strict-transport-security") ?? "";
  const xfo = res.headers.get("x-frame-options") ?? "";
  const xcto = res.headers.get("x-content-type-options") ?? "";
  const rp = res.headers.get("referrer-policy") ?? "";
  const pp = res.headers.get("permissions-policy") ?? "";
  const csp = res.headers.get("content-security-policy") ?? "";

  if (baseUrl.startsWith("https://")) {
    check("Strict-Transport-Security header set", hsts.includes("max-age="), hsts || "missing");
  }
  check("X-Frame-Options: DENY", xfo.toUpperCase() === "DENY", xfo || "missing");
  check("X-Content-Type-Options: nosniff", xcto.toLowerCase() === "nosniff", xcto || "missing");
  check("Referrer-Policy header set", rp.length > 0, rp || "missing");
  check(
    "Permissions-Policy restricts sensors",
    pp.includes("camera=()") && pp.includes("microphone=()"),
    pp || "missing",
  );
  check(
    "Enforced Content-Security-Policy with nonce set",
    csp.includes("'nonce-"),
    csp ? "enforced" : "missing or report-only",
  );

  const cfg = await rpc.public.config({});
  const turnstileEnabled = Boolean(cfg.turnstileSiteKey);
  check(
    "Cloudflare Turnstile enabled on /sign-in",
    turnstileEnabled ||
      html.includes("challenges.cloudflare.com/turnstile") ||
      html.includes("cf-turnstile"),
    turnstileEnabled ? "public.config turnstileSiteKey set" : `HTTP ${res.status}`,
  );
}

say(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
