// Live smoke test for remy-id: checks /health, OIDC discovery, config, pages, and typed oRPC client.
import { createRpcClient } from "../src/lib/rpc-client";
import { REMY_ID_PRIMARY_HOST } from "../src/lib/setup-spec";
import { say } from "./_lib";

const base = process.env.REMY_ID_URL ?? `https://${REMY_ID_PRIMARY_HOST}`;

const healthRes = await fetch(`${base}/health`);
if (!healthRes.ok) {
  throw new Error(`/health failed: ${healthRes.status} ${await healthRes.text()}`);
}
say(`OK /health: ${JSON.stringify(await healthRes.json())}`);

const oidcRes = await fetch(`${base}/.well-known/openid-configuration`);
if (!oidcRes.ok) {
  throw new Error(`/.well-known/openid-configuration failed: ${oidcRes.status}`);
}
const oidc = (await oidcRes.json()) as { issuer?: string; authorization_endpoint?: string };
if (!oidc.issuer || !oidc.authorization_endpoint) {
  throw new Error(`Invalid OIDC metadata: ${JSON.stringify(oidc)}`);
}
say(`OK OIDC issuer: ${oidc.issuer}`);

const configRes = await fetch(`${base}/api/config`);
if (!configRes.ok) {
  throw new Error(`/api/config failed: ${configRes.status}`);
}
const cfg = (await configRes.json()) as {
  turnstileSiteKey?: string | null;
  emailOtpEnabled?: boolean;
  googleEnabled?: boolean;
  appleEnabled?: boolean;
};
say(`OK /api/config turnstile: ${cfg.turnstileSiteKey ? "enabled" : "disabled"}`);
// Older deploys don't report it; they always had email codes on.
say(`OK /api/config email codes: ${cfg.emailOtpEnabled === false ? "turned off" : "enabled"}`);
say(`OK /api/config google: ${cfg.googleEnabled ? "enabled" : "disabled"}`);
say(`OK /api/config apple: ${cfg.appleEnabled ? "enabled" : "disabled"}`);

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
  say(`OK ${path}: ${res.status}`);
}

// Exercise the real typed oRPC browser client (not raw fetch) so RPCLink mismatches fail smoke tests.
const rpcClient = createRpcClient(base);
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
for (const item of status.readiness) {
  say(`   [${item.done ? "x" : " "}] (${item.tier}) ${item.label} — ${item.detail}`);
}
if (status.nextAction) {
  say(`   Next: ${status.nextAction.title} -> ${status.nextAction.command}`);
}

// Verify RFC 9728 OAuth protected resource metadata and that /api/mcp rejects unauthenticated calls.
const prmRes = await fetch(`${base}/.well-known/oauth-protected-resource`);
if (!prmRes.ok) {
  throw new Error(`/.well-known/oauth-protected-resource failed: ${prmRes.status}`);
}
const prm = (await prmRes.json()) as {
  resource?: string;
  authorization_servers?: Array<string>;
};
if (!prm.resource || !prm.authorization_servers?.length) {
  throw new Error(`Invalid protected resource metadata: ${JSON.stringify(prm)}`);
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
say("OK /api/mcp locked down (401 + WWW-Authenticate OAuth challenge)");
