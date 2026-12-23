// Live smoke test for remy-id: checks /health, OIDC discovery, config, pages, and setup progress.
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
  googleEnabled?: boolean;
  appleEnabled?: boolean;
};
say(`OK /api/config turnstile: ${cfg.turnstileSiteKey ? "enabled" : "disabled"}`);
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

const rpcRes = await fetch(`${base}/api/rpc/setup/status`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ json: {} }),
});
if (!rpcRes.ok) {
  throw new Error(`/api/rpc/setup/status failed: ${rpcRes.status}`);
}
const rpcData = (await rpcRes.json()) as {
  json?: {
    progress?: {
      requiredCompleted: number;
      requiredTotal: number;
      optionalCompleted: number;
      optionalTotal: number;
    };
    nextAction?: { title: string; command: string } | null;
    readiness?: Array<{ label: string; tier: string; done: boolean; detail: string }>;
    providers?: Array<{ id: string; state: string; hint?: string | null; missingKeys?: Array<string> }>;
  };
};
const providers = rpcData.json?.providers ?? [];
say(
  `OK /api/rpc/setup/status providers: ${providers
    .map((p) => {
      const baseLabel =
        p.missingKeys && p.missingKeys.length > 0 && p.state === "partial"
          ? `${p.id}=${p.state}(missing:${p.missingKeys.join("+")})`
          : `${p.id}=${p.state}`;
      return p.hint ? `${baseLabel}[${p.hint}]` : baseLabel;
    })
    .join(", ")}`,
);
const p = rpcData.json?.progress;
if (p) {
  say(
    `OK Progress: required ${p.requiredCompleted}/${p.requiredTotal} ready · optional social ${p.optionalCompleted}/${p.optionalTotal} enabled`,
  );
}
for (const item of rpcData.json?.readiness ?? []) {
  say(`   [${item.done ? "x" : " "}] (${item.tier}) ${item.label} — ${item.detail}`);
}
if (rpcData.json?.nextAction) {
  say(`   Next: ${rpcData.json.nextAction.title} -> ${rpcData.json.nextAction.command}`);
}
