// `bun run setup:turnstile`: zero-argument Turnstile provisioning via fnox + NodeWarden + Cloudflare API.
// Reuses or creates the "remy-id" managed Turnstile widget, saves TURNSTILE_SITE_KEY and
// TURNSTILE_SECRET_KEY to NodeWarden (Projects/remy-id), and pipes them into `void secret put` — never printed.
import { REMY_ID_CLIENT_NAME, REMY_ID_VAULT_FOLDER, providerDomains } from "../src/lib/setup-spec";
import { putSecret, say, stop, vaultSet, workerSecretNames } from "./_lib";

const WIDGET_NAME = REMY_ID_CLIENT_NAME;
const DOMAINS = [...providerDomains(), "localhost"];
const CF_API = "https://api.cloudflare.com/client/v4";

interface CfResponse<T> {
  success: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: T;
}

interface CfWidget {
  sitekey: string;
  secret?: string;
  name: string;
  domains: Array<string>;
}

async function cfRequest<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${CF_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json()) as CfResponse<T>;
  if (!res.ok || !body.success || body.result === undefined) {
    const details = body.errors
      ?.map((e) => `${e.code ?? res.status}: ${e.message ?? "error"}`)
      .join("; ");
    if (res.status === 403 || res.status === 401) {
      stop(
        `Cloudflare API returned ${res.status} (${details || "unauthorized"}).\n` +
          `Give CLOUDFLARE_API_TOKEN the "Account: Turnstile Sites: Edit" permission in Cloudflare and re-run \`bun run setup:turnstile\`.`,
      );
    }
    stop(`Cloudflare API ${path} failed (${res.status}): ${details || "unknown error"}`);
  }
  return body.result;
}

async function ensureWidgetKeys(
  token: string,
  accountId: string,
): Promise<{ sitekey: string; secret: string }> {
  const widgets = await cfRequest<Array<CfWidget>>(
    token,
    `/accounts/${accountId}/challenges/widgets`,
  );
  const existing = widgets.find((w) => w.name === WIDGET_NAME);

  if (existing) {
    const details = await cfRequest<CfWidget>(
      token,
      `/accounts/${accountId}/challenges/widgets/${encodeURIComponent(existing.sitekey)}`,
    );
    if (!details.secret) {
      stop(`Found Turnstile widget "${WIDGET_NAME}" but Cloudflare API did not return a secret.`);
    }
    say(`ok   reused existing Turnstile widget "${WIDGET_NAME}"`);
    return { sitekey: details.sitekey, secret: details.secret };
  }

  const created = await cfRequest<CfWidget>(token, `/accounts/${accountId}/challenges/widgets`, {
    method: "POST",
    body: JSON.stringify({
      name: WIDGET_NAME,
      domains: DOMAINS,
      mode: "managed",
      region: "world",
    }),
  });
  if (!created.sitekey || !created.secret) {
    stop(`Created Turnstile widget "${WIDGET_NAME}" but response was missing sitekey or secret.`);
  }
  say(`ok   created Turnstile widget "${WIDGET_NAME}" for ${DOMAINS.join(", ")}`);
  return { sitekey: created.sitekey, secret: created.secret };
}

async function main() {
  const forceSync = process.argv.includes("--sync");
  const onWorker = workerSecretNames();

  let siteKey = process.env.TURNSTILE_SITE_KEY?.trim() || "";
  let secretKey = process.env.TURNSTILE_SECRET_KEY?.trim() || "";
  const hasSiteOnWorker = /\bTURNSTILE_SITE_KEY\b/.test(onWorker);
  const hasSecretOnWorker = /\bTURNSTILE_SECRET_KEY\b/.test(onWorker);

  if (siteKey && secretKey && hasSiteOnWorker && hasSecretOnWorker && !forceSync) {
    say(
      `ok   TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY already in NodeWarden (${REMY_ID_VAULT_FOLDER}) and on the Worker`,
    );
    return;
  }

  if (!siteKey || !secretKey) {
    const cfToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
    const cfAccountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
    if (!cfToken || !cfAccountId) {
      stop(
        "Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID (run via `bun run setup:turnstile`).",
      );
    }
    const widget = await ensureWidgetKeys(cfToken, cfAccountId);
    siteKey = widget.sitekey;
    secretKey = widget.secret;
    await vaultSet("TURNSTILE_SITE_KEY", siteKey);
    await vaultSet("TURNSTILE_SECRET_KEY", secretKey);
    say(
      `ok   stored TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY in NodeWarden (${REMY_ID_VAULT_FOLDER})`,
    );
  }

  if (!hasSiteOnWorker || forceSync) {
    putSecret("TURNSTILE_SITE_KEY", siteKey);
  } else {
    say("ok   TURNSTILE_SITE_KEY already on the Worker");
  }

  if (!hasSecretOnWorker || forceSync) {
    putSecret("TURNSTILE_SECRET_KEY", secretKey);
  } else {
    say("ok   TURNSTILE_SECRET_KEY already on the Worker");
  }
}

await main();
