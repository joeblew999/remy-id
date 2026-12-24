// `bun run setup turnstile`: zero-argument Turnstile provisioning via fnox + NodeWarden + Cloudflare
// API, on the target the runner picked (`-- --target staging`). Reuses or creates the target's own
// managed Turnstile widget (named after its Worker: remy-id, remy-id-staging), saves
// TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY to the target's NodeWarden folder, and pipes them into
// `void secret put` — never printed.
//   -- --sync    re-push NodeWarden's keys to the Worker
//   -- --wizard  ignore NodeWarden's keys: reuse the target's widget (or create one) and store its keys
// Ends with a live check: the live /sign-in renders this site key and Cloudflare accepts the secret.
import { z } from "zod";
import { providerDomains } from "../src/lib/setup-spec";
import { cliSite, putSecret, remyIdOrigin, say, stop, targetCmd, vaultSet } from "./_lib";
import { probeTurnstileSecret, shortSiteKey, waitForLiveTurnstile } from "./turnstile";
import { requireWorkerSecretNames } from "./worker-state";

const SITE = cliSite();
const WIDGET_NAME = SITE.clientName;
const DOMAINS = [...providerDomains(SITE), "localhost"];
const CF_API = "https://api.cloudflare.com/client/v4";

/** Cloudflare API v4 envelope; `result` is parsed separately with the caller's schema. */
const CfEnvelopeSchema = z.object({
  success: z.boolean(),
  errors: z
    .array(z.object({ code: z.number().optional(), message: z.string().optional() }))
    .optional(),
  result: z.unknown().optional(),
});

/** The Turnstile widget fields this script reads (`secret` only comes back on create/get). */
const CfWidgetSchema = z.object({
  sitekey: z.string(),
  secret: z.string().optional(),
  name: z.string(),
});

async function cfRequest<T>(
  token: string,
  path: string,
  resultSchema: z.ZodType<T>,
  init?: RequestInit,
): Promise<T> {
  // Caller headers win over the defaults, whatever HeadersInit shape (object, tuples, Headers) they use.
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  });
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
  const res = await fetch(`${CF_API}${path}`, { ...init, headers });
  const body = CfEnvelopeSchema.safeParse(await res.json());
  if (!res.ok || !body.success || !body.data.success || body.data.result === undefined) {
    const details = body.data?.errors
      ?.map((e) => `${e.code ?? res.status}: ${e.message ?? "error"}`)
      .join("; ");
    if (res.status === 403 || res.status === 401) {
      stop(
        `Cloudflare API returned ${res.status} (${details || "unauthorized"}).\n` +
          `Give CLOUDFLARE_API_TOKEN the "Account: Turnstile Sites: Edit" permission in Cloudflare and re-run \`${targetCmd("bun run setup turnstile")}\`.`,
      );
    }
    stop(`Cloudflare API ${path} failed (${res.status}): ${details || "unknown error"}`);
  }
  const result = resultSchema.safeParse(body.data.result);
  if (!result.success) {
    stop(`Cloudflare API ${path} returned an unexpected result: ${result.error.message}`);
  }
  return result.data;
}

async function ensureWidgetKeys(
  token: string,
  accountId: string,
): Promise<{ sitekey: string; secret: string }> {
  // per_page: the account holds other services' widgets too; the default page could miss ours.
  const widgets = await cfRequest(
    token,
    `/accounts/${accountId}/challenges/widgets?per_page=100`,
    z.array(CfWidgetSchema),
  );
  const existing = widgets.find((w) => w.name === WIDGET_NAME);

  if (existing) {
    const details = await cfRequest(
      token,
      `/accounts/${accountId}/challenges/widgets/${encodeURIComponent(existing.sitekey)}`,
      CfWidgetSchema,
    );
    if (!details.secret) {
      stop(`Found Turnstile widget "${WIDGET_NAME}" but Cloudflare API did not return a secret.`);
    }
    say(`ok   reused existing Turnstile widget "${WIDGET_NAME}"`);
    return { sitekey: details.sitekey, secret: details.secret };
  }

  const created = await cfRequest(
    token,
    `/accounts/${accountId}/challenges/widgets`,
    CfWidgetSchema,
    {
      method: "POST",
      body: JSON.stringify({
        name: WIDGET_NAME,
        domains: DOMAINS,
        mode: "managed",
        region: "world",
      }),
    },
  );
  if (!created.sitekey || !created.secret) {
    stop(`Created Turnstile widget "${WIDGET_NAME}" but response was missing sitekey or secret.`);
  }
  say(`ok   created Turnstile widget "${WIDGET_NAME}" for ${DOMAINS.join(", ")}`);
  return { sitekey: created.sitekey, secret: created.secret };
}

/**
 * Live proof: the deployed /sign-in renders this site key, and Cloudflare accepts the secret.
 * Keys being "set" is not enough: a deleted widget's keys look set but break every email code.
 */
async function verifyLive(siteKey: string, secretKey: string) {
  const origin = remyIdOrigin();
  const shown = await waitForLiveTurnstile((live) => live === siteKey, origin);
  say(
    shown
      ? `ok   live ${origin}/sign-in renders the Turnstile widget (site key ${shortSiteKey(siteKey)})`
      : `warn live ${origin} public config does not show site key ${shortSiteKey(siteKey)} yet: check again with ${targetCmd("bun run doctor")}`,
  );
  const secret = await probeTurnstileSecret(secretKey);
  if (secret === "valid") {
    say("ok   Cloudflare accepts TURNSTILE_SECRET_KEY");
  } else if (secret === "invalid") {
    say(
      `warn Cloudflare rejects TURNSTILE_SECRET_KEY (its widget is gone?): every email code request will fail. Fix: ${targetCmd("bun run setup turnstile -- --wizard")}`,
    );
    process.exitCode = 1;
  } else {
    say(
      `warn could not ask Cloudflare about TURNSTILE_SECRET_KEY; check again with ${targetCmd("bun run doctor")}`,
    );
  }
}

async function main() {
  const forceSync = process.argv.includes("--sync");
  const forceWizard = process.argv.includes("--wizard");
  const onWorker = await requireWorkerSecretNames();

  let siteKey = forceWizard ? "" : process.env.TURNSTILE_SITE_KEY?.trim() || "";
  let secretKey = forceWizard ? "" : process.env.TURNSTILE_SECRET_KEY?.trim() || "";
  const hasSiteOnWorker = /\bTURNSTILE_SITE_KEY\b/.test(onWorker);
  const hasSecretOnWorker = /\bTURNSTILE_SECRET_KEY\b/.test(onWorker);
  // Keys fresh from Cloudflare always go to the Worker: the ones there may belong to a deleted widget.
  let fresh = false;

  if (siteKey && secretKey && hasSiteOnWorker && hasSecretOnWorker && !forceSync) {
    say(
      `ok   TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY already in NodeWarden (${SITE.vaultFolder}) and on the Worker`,
    );
    await verifyLive(siteKey, secretKey);
    return;
  }

  if (!siteKey || !secretKey) {
    const cfToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
    const cfAccountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
    if (!cfToken || !cfAccountId) {
      stop(
        `Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID (run via \`${targetCmd("bun run setup turnstile")}\`).`,
      );
    }
    const widget = await ensureWidgetKeys(cfToken, cfAccountId);
    siteKey = widget.sitekey;
    secretKey = widget.secret;
    fresh = true;
    await vaultSet("TURNSTILE_SITE_KEY", siteKey);
    await vaultSet("TURNSTILE_SECRET_KEY", secretKey);
    say(
      `ok   stored TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY in NodeWarden (${SITE.vaultFolder})`,
    );
  }

  // Site key first: with only the site key set, the page shows the widget and the Worker doesn't
  // check yet. The other order would briefly demand a token the page can't produce.
  if (!hasSiteOnWorker || forceSync || fresh) {
    putSecret("TURNSTILE_SITE_KEY", siteKey);
  } else {
    say("ok   TURNSTILE_SITE_KEY already on the Worker");
  }

  if (!hasSecretOnWorker || forceSync || fresh) {
    putSecret("TURNSTILE_SECRET_KEY", secretKey);
  } else {
    say("ok   TURNSTILE_SECRET_KEY already on the Worker");
  }
  await verifyLive(siteKey, secretKey);
}

await main();
