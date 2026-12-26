// `bun run verify:security [-- --target <name>] [-- --url <https://...>]`
// Live security audit for any deployed Remy ID instance: proves OIDC/JWKS health,
// default-deny on MCP/oRPC/Admin/Clients, forged-token rejection, HTTP security headers,
// and Turnstile presence on /sign-in.

import { z } from "zod";
import { cliSite, say } from "./_lib";

function flagValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const DiscoverySchema = z.object({
  issuer: z.string().min(1),
  jwks_uri: z.string().min(1),
});

const JwksSchema = z.object({
  keys: z.array(z.object({ kty: z.string() })),
});

const SetupStatusSchema = z.object({
  json: z.object({ turnstileEnabled: z.boolean() }).optional(),
});

const baseUrl = (flagValue("--url") ?? cliSite().origin).replace(/\/+$/, "");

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

say(`Verifying security posture of ${baseUrl}\n`);

// 1. Health endpoint
{
  const res = await fetch(`${baseUrl}/health`, { redirect: "manual" });
  check("GET /health responds 200", res.status === 200, `HTTP ${res.status}`);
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

// 3. Unauthenticated MCP denied with RFC 9728 WWW-Authenticate
{
  const res = await fetch(`${baseUrl}/api/mcp`, { redirect: "manual" });
  const wwwAuth = res.headers.get("www-authenticate") ?? "";
  check(
    "Unauthenticated GET /api/mcp denied with RFC 9728 metadata",
    res.status === 401 && wwwAuth.includes("resource_metadata="),
    `HTTP ${res.status}`,
  );
}

// 4. Forged bearer token on MCP rejected
{
  const res = await fetch(`${baseUrl}/api/mcp`, {
    headers: { Authorization: "Bearer forged.jwt.token" },
    redirect: "manual",
  });
  check("Forged bearer token on /api/mcp rejected", res.status === 401, `HTTP ${res.status}`);
}

// 5. Unauthenticated /admin redirects to /sign-in
{
  const res = await fetch(`${baseUrl}/admin`, { redirect: "manual" });
  const loc = res.headers.get("location") ?? "";
  check(
    "Unauthenticated GET /admin redirects to /sign-in",
    res.status === 302 && loc.includes("/sign-in"),
    `HTTP ${res.status} -> ${loc}`,
  );
}

// 6. Unauthenticated admin oRPC procedures denied (default-deny)
for (const proc of ["clients/list", "users/list", "audit/list", "keys/list"]) {
  const res = await fetch(`${baseUrl}/api/rpc/${proc}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ json: {} }),
    redirect: "manual",
  });
  check(
    `Unauthenticated POST /api/rpc/${proc} denied`,
    res.status === 401 || res.status === 403,
    `HTTP ${res.status}`,
  );
}

// 7. Unauthenticated legacy POST /api/clients denied
{
  const res = await fetch(`${baseUrl}/api/clients`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "attacker" }),
    redirect: "manual",
  });
  check(
    "Unauthenticated POST /api/clients denied",
    res.status === 401 || res.status === 403,
    `HTTP ${res.status}`,
  );
}

// 8. Security headers + Turnstile on /sign-in
{
  const res = await fetch(`${baseUrl}/sign-in`, { redirect: "manual" });
  const html = await res.text();
  const hsts = res.headers.get("strict-transport-security") ?? "";
  const xfo = res.headers.get("x-frame-options") ?? "";
  const xcto = res.headers.get("x-content-type-options") ?? "";
  const rp = res.headers.get("referrer-policy") ?? "";
  const pp = res.headers.get("permissions-policy") ?? "";
  const csp =
    res.headers.get("content-security-policy") ??
    res.headers.get("content-security-policy-report-only") ??
    "";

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
    "Content-Security-Policy with nonce set",
    csp.includes("'nonce-"),
    csp ? "present" : "missing",
  );

  const statusRes = await fetch(`${baseUrl}/api/rpc/setup/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ json: {} }),
  });
  const parsedStatus = statusRes.ok ? SetupStatusSchema.safeParse(await statusRes.json()) : null;
  const turnstileEnabled =
    parsedStatus?.success && parsedStatus.data.json?.turnstileEnabled === true;
  check(
    "Cloudflare Turnstile enabled on /sign-in",
    turnstileEnabled ||
      html.includes("challenges.cloudflare.com/turnstile") ||
      html.includes("cf-turnstile"),
    turnstileEnabled ? "turnstileEnabled=true" : `HTTP ${res.status}`,
  );
}

say(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
