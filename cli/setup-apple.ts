// `bun run setup:apple`: idempotent guided CLI wizard for Sign in with Apple setup.
// No secrets are passed as CLI args or printed.
// - If APPLE_CLIENT_ID and APPLE_CLIENT_SECRET already exist in NodeWarden (Projects/remy-id)
//   and on the Worker, prints status and exits cleanly (pass `--sync` to force overwrite, `--wizard` to replace).
// - Otherwise walks step-by-step through Apple Developer Console, copying domains and return URLs
//   to the macOS clipboard (Cmd+V), then saves both secrets to NodeWarden and syncs to the Worker.
import {
  REMY_ID_APP_NAME,
  REMY_ID_PRIMARY_HOST,
  REMY_ID_VAULT_FOLDER,
  providerDomains,
  providerRedirectUris,
  providerSecretNames,
} from "../src/lib/setup-spec";
import {
  copyValue,
  openUrl,
  putSecret,
  readLine,
  say,
  vaultSet,
  waitEnter,
  workerSecretNames,
} from "./_lib";

const LIVE_CONFIG_URL = `https://${REMY_ID_PRIMARY_HOST}/api/config`;
const DOMAINS = providerDomains();
const REDIRECT_URIS = providerRedirectUris("apple");
const [ID_KEY, SECRET_KEY] = providerSecretNames("apple");

function printSummaryUrls() {
  say("\nSign in with Apple Services ID settings:");
  say("  Domains and Subdomains:");
  for (const domain of DOMAINS) {
    say(`    ${domain}`);
  }
  say("  Return URLs:");
  for (const uri of REDIRECT_URIS) {
    say(`    ${uri}`);
  }
  say("");
}

function runCopyOnlyUrisWizard() {
  say("\n=== Remy ID — Sign in with Apple URLs ===");
  openUrl(
    "https://developer.apple.com/account/resources/identifiers/list/serviceId",
    "Apple Developer Services IDs",
  );
  printSummaryUrls();
  for (const domain of DOMAINS) {
    copyValue(domain, "Domain");
    waitEnter("     Paste in Apple Developer, then press Enter... ");
  }
  for (const uri of REDIRECT_URIS) {
    copyValue(uri, "Return URL");
    waitEnter("     Paste in Apple Developer, then press Enter... ");
  }
  say("\nClick Save & Continue in Apple Developer.");
}

function promptRequired(label: string, hidden: boolean): string {
  while (true) {
    const val = readLine(label, hidden);
    if (!val) {
      say("     Value cannot be empty. Please try again.");
      continue;
    }
    return val;
  }
}

function runGuidedBrowserWizard(): { clientId: string; clientSecret: string } {
  say("\n=============================================================");
  say("  Remy ID — Guided Sign in with Apple Setup (4 short steps)");
  say("  We will open each Apple page and copy each value for you.");
  say("  Just paste with Cmd+V and press Enter to move on.");
  say("=============================================================");

  say("\nStep 1 of 4 — Register a Services ID");
  say("     Create a Services ID, enable Sign in with Apple, and note the identifier.");
  openUrl(
    "https://developer.apple.com/account/resources/identifiers/list/serviceId",
    "Apple Developer Services IDs",
  );
  copyValue(REMY_ID_APP_NAME, "Description");
  waitEnter("     Create/select your Services ID, then press Enter... ");

  say("\nStep 2 of 4 — Add Domains & Return URLs");
  for (let i = 0; i < DOMAINS.length; i++) {
    copyValue(DOMAINS[i], `Domain ${i + 1}/${DOMAINS.length}`);
    waitEnter("     Paste in Apple Developer, then press Enter... ");
  }
  for (let i = 0; i < REDIRECT_URIS.length; i++) {
    copyValue(REDIRECT_URIS[i], `Return URL ${i + 1}/${REDIRECT_URIS.length}`);
    waitEnter("     Paste in Apple Developer, then press Enter... ");
  }

  say("\nStep 3 of 4 — Create a Sign in with Apple Key (.p8)");
  say("     Enable Sign in with Apple on the key, download the .p8, and generate a client secret JWT.");
  openUrl("https://developer.apple.com/account/resources/authkeys/list", "Apple Developer Keys");
  copyValue(`${REMY_ID_APP_NAME} OAuth`, "Key name");
  waitEnter("     When you have your Services ID and JWT client secret ready, press Enter... ");

  say(`\nStep 4 of 4 — Save ${ID_KEY} & ${SECRET_KEY}`);
  say(`     Nothing will be printed back. Both go straight into NodeWarden (${REMY_ID_VAULT_FOLDER})`);
  say("     and your Cloudflare Worker.");
  const clientId = promptRequired(`     Paste Services ID (${ID_KEY}): `, false);
  const clientSecret = promptRequired(`     Paste client secret JWT (${SECRET_KEY}, hidden): `, true);
  return { clientId, clientSecret };
}

async function verifyLiveAppleEnabled() {
  try {
    const res = await fetch(LIVE_CONFIG_URL);
    if (!res.ok) {
      say(`warn could not check ${LIVE_CONFIG_URL} (HTTP ${res.status})`);
      return;
    }
    const cfg = (await res.json()) as { appleEnabled?: boolean };
    if (cfg.appleEnabled) {
      say(`ok   live ${LIVE_CONFIG_URL} reports appleEnabled: true`);
    } else {
      say(
        `warn live ${LIVE_CONFIG_URL} still reports appleEnabled: false (try: bun run deploy && bun run smoke)`,
      );
    }
  } catch {
    say(`warn could not reach ${LIVE_CONFIG_URL} — run 'bun run smoke' manually.`);
  }
}

async function main() {
  const forceSync = process.argv.includes("--sync");
  const forceWizard = process.argv.includes("--wizard");
  const openOnly = process.argv.includes("--open") || process.argv.includes("--uris");

  if (openOnly) {
    runCopyOnlyUrisWizard();
    return;
  }

  const onWorker = workerSecretNames();
  let clientId = forceWizard ? "" : process.env[ID_KEY]?.trim() || "";
  let clientSecret = forceWizard ? "" : process.env[SECRET_KEY]?.trim() || "";
  const hasIdOnWorker = new RegExp(`\\b${ID_KEY}\\b`).test(onWorker);
  const hasSecretOnWorker = new RegExp(`\\b${SECRET_KEY}\\b`).test(onWorker);

  if (
    clientId &&
    clientSecret &&
    hasIdOnWorker &&
    hasSecretOnWorker &&
    !forceSync &&
    !forceWizard
  ) {
    say(
      `ok   ${ID_KEY} and ${SECRET_KEY} already in NodeWarden (${REMY_ID_VAULT_FOLDER}) and on the Worker`,
    );
    await verifyLiveAppleEnabled();
    say(
      "\nTip: run `bun run setup:apple:open` to update URLs or `bun run setup:apple -- --wizard` to replace the key.",
    );
    return;
  }

  if (!clientId || !clientSecret || forceWizard) {
    const creds = runGuidedBrowserWizard();
    clientId = creds.clientId;
    clientSecret = creds.clientSecret;

    await vaultSet(ID_KEY, clientId);
    await vaultSet(SECRET_KEY, clientSecret);
    say(`ok   stored ${ID_KEY} and ${SECRET_KEY} in NodeWarden (${REMY_ID_VAULT_FOLDER})`);
  }

  if (!hasIdOnWorker || forceSync || forceWizard) {
    putSecret(ID_KEY, clientId);
  } else {
    say(`ok   ${ID_KEY} already on the Worker`);
  }

  if (!hasSecretOnWorker || forceSync || forceWizard) {
    putSecret(SECRET_KEY, clientSecret);
  } else {
    say(`ok   ${SECRET_KEY} already on the Worker`);
  }

  await verifyLiveAppleEnabled();
  say(`\nDone! Test 'Continue with Apple' at https://${REMY_ID_PRIMARY_HOST}/sign-in`);
}

await main();
