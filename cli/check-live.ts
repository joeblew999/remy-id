// Live smoke test for remy-id: checks /health, OIDC discovery, config, pages, and oRPC setup status.
import { REMY_ID_PRIMARY_HOST } from "../src/lib/setup-spec";

const base = process.env.REMY_ID_URL ?? `https://${REMY_ID_PRIMARY_HOST}`;

const healthRes = await fetch(`${base}/health`);
if (!healthRes.ok) {
  throw new Error(`/health failed: ${healthRes.status} ${await healthRes.text()}`);
}
console.log("OK /health:", await healthRes.json());

const oidcRes = await fetch(`${base}/.well-known/openid-configuration`);
if (!oidcRes.ok) {
  throw new Error(`/.well-known/openid-configuration failed: ${oidcRes.status}`);
}
const oidc = (await oidcRes.json()) as { issuer?: string; authorization_endpoint?: string };
if (!oidc.issuer || !oidc.authorization_endpoint) {
  throw new Error(`Invalid OIDC metadata: ${JSON.stringify(oidc)}`);
}
console.log("OK OIDC issuer:", oidc.issuer);

const configRes = await fetch(`${base}/api/config`);
if (!configRes.ok) {
  throw new Error(`/api/config failed: ${configRes.status}`);
}
const cfg = (await configRes.json()) as {
  turnstileSiteKey?: string | null;
  googleEnabled?: boolean;
};
console.log("OK /api/config turnstile:", cfg.turnstileSiteKey ? "enabled" : "disabled");
console.log("OK /api/config google:", cfg.googleEnabled ? "enabled" : "disabled");

const routes = [
  "/sign-in",
  "/account",
  "/admin/clients",
  "/admin/users",
  "/admin/audit",
  "/admin/keys",
  "/admin/setup",
  "/brand/tokens.css",
  "/brand/logo.svg",
  "/favicon.svg",
];
for (const path of routes) {
  const res = await fetch(`${base}${path}`);
  if (!res.ok) {
    throw new Error(`${path} failed: ${res.status}`);
  }
  console.log(`OK ${path}: ${res.status}`);
}

const rpcRes = await fetch(`${base}/api/rpc/setup/status`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ json: {} }),
});
if (!rpcRes.ok) {
  throw new Error(`/api/rpc/setup/status failed: ${rpcRes.status}`);
}
const rpcData = (await rpcRes.json()) as {
  json?: { providers?: Array<{ id: string; state: string }> };
};
const providers = rpcData.json?.providers ?? [];
console.log(
  "OK /api/rpc/setup/status providers:",
  providers.map((p) => `${p.id}=${p.state}`).join(", "),
);
