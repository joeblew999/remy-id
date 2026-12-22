// Live smoke test for remy-id: checks /health and root OIDC discovery metadata.
const REMY_ID_HOST = "id.remy.ubuntusoftware.net";
const base = process.env.REMY_ID_URL ?? `https://${REMY_ID_HOST}`;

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
