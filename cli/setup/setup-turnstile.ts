// `bun run setup turnstile`: Turnstile for the target the runner picked (`-- --target staging`),
// with no question. Its keys come from Cloudflare, not the secrets store (cli/turnstile-widget.ts):
// the target's managed widget (named after its Worker: remy-id, remy-id-staging) is read back with
// its secret, or created, and its keys go onto the Worker (`void secret put`, or Cloudflare's API
// outside a checkout), never printed and never stored.
//   -- --sync    put the widget's keys onto the Worker again
//   -- --wizard  ignore a site key the store still holds (an install from before): only the widget
//                named after the Worker counts
// A pair the store still holds is tolerated: its site key finds a widget set up by hand, and the
// pair is used only when Cloudflare can't be asked. Ends with a live check: the live /sign-in
// renders this site key and Cloudflare accepts the secret.
import { providerDomains } from "../../server/lib/setup/setup-spec";
import { cliSite, cliVault, putSecret, remyIdOrigin, say, stop, targetCmd } from "../lib/_lib";
import { cloudflareApi } from "../cloudflare/cloudflare-api";
import { PERMISSIONS, permissionLabel } from "../cloudflare/cloudflare-permissions";
import {
  liveTurnstileSiteKey,
  probeTurnstileSecret,
  shortSiteKey,
  waitForLiveTurnstile,
} from "../cloudflare/turnstile";
import {
  createTurnstileWidget,
  readTurnstileWidget,
  storedTurnstileKeys,
} from "../cloudflare/turnstile-widget";
import type { TurnstileKeys } from "../cloudflare/turnstile-widget";
import { requireWorkerSecretNames } from "../cloudflare/worker-state";

const SITE = cliSite();
const WIDGET_NAME = SITE.clientName;
const DOMAINS = [...providerDomains(SITE), "localhost"];
const NEEDS = `Give the Cloudflare token ${permissionLabel(PERMISSIONS.turnstile)} (check it with ${targetCmd("bun run preflight")}), then run ${targetCmd("bun run setup turnstile")} again.`;

/**
 * The widget's keys: read back from Cloudflare (by its name, else by the stored site key), or a new
 * widget; `fresh` when Cloudflare made it now. A stored pair only when Cloudflare can't be asked.
 */
async function widgetKeys(wizard: boolean): Promise<{ keys: TurnstileKeys; fresh: boolean }> {
  const stored = wizard ? null : storedTurnstileKeys(process.env);
  const api = cloudflareApi();
  if (!api) {
    if (stored) {
      say(
        `warn no Cloudflare token: using the Turnstile keys ${cliVault().name} still holds (Cloudflare not asked)`,
      );
      return { keys: stored, fresh: false };
    }
    stop(
      `Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID (run via \`${targetCmd("bun run setup turnstile")}\`).`,
    );
  }
  const read = await readTurnstileWidget(api, WIDGET_NAME, stored?.sitekey);
  if (read.kind === "widget") {
    say(
      read.via === "name"
        ? `ok   read the keys of the Turnstile widget "${WIDGET_NAME}" from Cloudflare`
        : `ok   read the keys of the Turnstile widget "${read.name}" from Cloudflare (${cliVault().name}'s site key points at it)`,
    );
    if (stored && (stored.sitekey !== read.sitekey || stored.secret !== read.secret)) {
      say(
        `note ${cliVault().name} holds an older Turnstile pair: Cloudflare's widget is used, the stored pair is ignored`,
      );
    }
    return { keys: read, fresh: false };
  }
  if (read.kind === "unknown") {
    if (stored) {
      say(
        `warn Cloudflare can't be asked about Turnstile (${read.reason}): using the keys ${cliVault().name} still holds`,
      );
      return { keys: stored, fresh: false };
    }
    stop(
      `Cloudflare can't be asked about Turnstile (${read.reason}).${read.refused ? ` ${NEEDS}` : ""}`,
    );
  }
  if (stored) {
    say(
      `note ${cliVault().name}'s Turnstile keys belong to no widget on this account (deleted?): a new widget replaces them`,
    );
  }
  const created = await createTurnstileWidget(api, WIDGET_NAME, DOMAINS);
  if ("error" in created) {
    stop(
      `Could not create the Turnstile widget "${WIDGET_NAME}" (${created.error}).${created.refused ? ` ${NEEDS}` : ""}`,
    );
  }
  say(`ok   created Turnstile widget "${WIDGET_NAME}" for ${DOMAINS.join(", ")}`);
  return { keys: created, fresh: true };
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
  const wizard = process.argv.includes("--wizard");
  const onWorker = await requireWorkerSecretNames();
  const hasSiteOnWorker = /\bTURNSTILE_SITE_KEY\b/.test(onWorker);
  const hasSecretOnWorker = /\bTURNSTILE_SECRET_KEY\b/.test(onWorker);

  const { keys, fresh } = await widgetKeys(wizard);
  // Worker secrets can't be read back: the live /sign-in's site key says whether the Worker holds
  // this widget's keys. Another widget's keys there are replaced.
  let push = forceSync || fresh || !hasSiteOnWorker || !hasSecretOnWorker;
  if (!push) {
    const live = await liveTurnstileSiteKey(remyIdOrigin());
    if (typeof live === "string" && live !== keys.sitekey) {
      say(
        `warn the live /sign-in renders site key ${shortSiteKey(live)}, not the widget's ${shortSiteKey(keys.sitekey)}: putting the widget's keys on the Worker`,
      );
      push = true;
    } else {
      say("ok   TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY already on the Worker");
    }
  }
  if (push) {
    // Site key first: with only the site key set, the page shows the widget and the Worker doesn't
    // check yet. The other order would briefly demand a token the page can't produce.
    await putSecret("TURNSTILE_SITE_KEY", keys.sitekey);
    await putSecret("TURNSTILE_SECRET_KEY", keys.secret);
  }
  await verifyLive(keys.sitekey, keys.secret);
}

await main();
