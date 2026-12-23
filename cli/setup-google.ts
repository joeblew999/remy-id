// `bun run setup:google`: complete guided CLI wizard for dedicated Google OAuth setup.
// No secrets are passed as CLI args or printed.
// - If GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET already exist in NodeWarden (Projects/remy-id),
//   syncs them straight to the Worker (pass `--sync` to force overwrite, `--wizard` to re-run steps).
// - Otherwise walks step-by-step through Google Cloud Console, opening each page and copying
//   every value to the macOS clipboard (Cmd+V) one at a time, then saves both secrets to NodeWarden
//   (Projects/remy-id), syncs them to the Worker via `void secret put`, and verifies live /api/config.
import {
  REMY_ID_APP_NAME,
  REMY_ID_CLIENT_NAME,
  REMY_ID_ORIGINS,
  REMY_ID_PRIMARY_HOST,
  REMY_ID_VAULT_FOLDER,
  providerRedirectUris,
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
const ORIGINS = [...REMY_ID_ORIGINS];
const REDIRECT_URIS = providerRedirectUris("google");

function firstAdminEmail(): string {
  const raw = process.env.ADMIN_EMAILS?.trim() ?? "";
  return (
    raw
      .split(",")
      .map((e) => e.trim())
      .find(Boolean) ?? ""
  );
}

function existingClientUrl(): string | null {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() ?? "";
  const match = clientId.match(/^(\d+)-/);
  if (!match) {
    return null;
  }
  return `https://console.cloud.google.com/auth/clients/${encodeURIComponent(clientId)}?project=${encodeURIComponent(match[1])}`;
}

function printSummaryUrls() {
  say("\nGoogle OAuth 2.0 Web client URLs:");
  say("  Authorized JavaScript origins:");
  for (const origin of ORIGINS) {
    say(`    ${origin}`);
  }
  say("  Authorized redirect URIs:");
  for (const uri of REDIRECT_URIS) {
    say(`    ${uri}`);
  }
  say("");
}

function runCopyOnlyUrisWizard() {
  say("\n=== Remy ID — Google OAuth URLs ===");
  const existing = existingClientUrl();
  openUrl(
    existing ?? "https://console.cloud.google.com/auth/clients/create",
    "Google Cloud Console",
  );
  printSummaryUrls();
  for (const origin of ORIGINS) {
    copyValue(origin, "Authorized JavaScript origin");
    waitEnter("     Paste in Google Cloud Console, then press Enter... ");
  }
  for (const uri of REDIRECT_URIS) {
    copyValue(uri, "Authorized redirect URI");
    waitEnter("     Paste in Google Cloud Console, then press Enter... ");
  }
  say("\nClick Save in Google Cloud Console (changes can take 1–5 minutes to apply).");
}

function promptClientId(): string {
  while (true) {
    const val = readLine("     Paste Google Client ID: ", false);
    if (!val) {
      say(
        "     Client ID cannot be empty. Copy it from the Google OAuth client popup and try again.",
      );
      continue;
    }
    if (!val.endsWith(".apps.googleusercontent.com")) {
      const answer = readLine(
        "     Warning: expected it to end with '.apps.googleusercontent.com'. Use it anyway? (y/N): ",
        false,
      );
      if (answer.toLowerCase() !== "y") {
        continue;
      }
    }
    return val;
  }
}

function promptClientSecret(): string {
  while (true) {
    const val = readLine("     Paste Google Client Secret (hidden): ", true);
    if (!val) {
      say("     Client Secret cannot be empty. Try again.");
      continue;
    }
    return val;
  }
}

function runGuidedBrowserWizard(): { clientId: string; clientSecret: string } {
  const adminEmail = firstAdminEmail();

  say("\n=============================================================");
  say("  Remy ID — Guided Google Sign-In Setup (6 short steps)");
  say("  We will open each Google page and copy each value for you.");
  say("  Just paste with Cmd+V and press Enter to move on.");
  say("=============================================================");

  say("\nStep 1 of 6 — Create or select a dedicated Google Cloud project");
  say("     Keeping Remy ID in its own project keeps branding and secrets clean.");
  say("     Note: Google may add digits to the Project ID (e.g. remy-id-123456).");
  openUrl("https://console.cloud.google.com/projectcreate", "New GCP Project");
  copyValue(REMY_ID_APP_NAME, "Project name");
  const enteredProject = readLine(
    "     Paste the exact Project ID from Google Cloud [remy-id]: ",
    false,
  ).trim();
  const projectId = enteredProject || REMY_ID_CLIENT_NAME;
  const projectQuery = `?project=${encodeURIComponent(projectId)}`;
  say(`     Using GCP project: ${projectId}`);

  say("\nStep 2 of 6 — Configure Google Auth Branding (Consent Screen)");
  say("     Choose Audience: External (if asked).");
  openUrl(`https://console.cloud.google.com/auth/branding${projectQuery}`, "OAuth Branding");
  copyValue(REMY_ID_APP_NAME, "App name");
  waitEnter("     Paste App name, then press Enter to copy your support email... ");
  if (adminEmail) {
    copyValue(adminEmail, "Support & contact email");
    waitEnter("     Paste email in both email fields, click Save, then press Enter... ");
  } else {
    say("     Enter your support & contact email, click Save.");
    waitEnter();
  }

  say("\nStep 3 of 6 — Create the Web OAuth Client");
  say("     Set Application type to: Web application");
  openUrl(
    `https://console.cloud.google.com/auth/clients/create${projectQuery}`,
    "Create OAuth Client",
  );
  copyValue(REMY_ID_CLIENT_NAME, "Client name");
  waitEnter("     Select 'Web application', paste the name, then press Enter... ");

  say("\nStep 4 of 6 — Add Authorized JavaScript origins (2 items)");
  say("     Under 'Authorized JavaScript origins', click '+ Add URI' for each:");
  for (let i = 0; i < ORIGINS.length; i++) {
    copyValue(ORIGINS[i], `Origin ${i + 1}/${ORIGINS.length}`);
    waitEnter("     Click '+ Add URI', paste, then press Enter... ");
  }

  say("\nStep 5 of 6 — Add Authorized redirect URIs (2 items)");
  say("     Under 'Authorized redirect URIs', click '+ Add URI' for each:");
  for (let i = 0; i < REDIRECT_URIS.length; i++) {
    copyValue(REDIRECT_URIS[i], `Redirect URI ${i + 1}/${REDIRECT_URIS.length}`);
    waitEnter("     Click '+ Add URI', paste, then press Enter... ");
  }
  say("     Now click 'Create' in Google Cloud Console.");
  say("     Google will show a popup with your new Client ID and Client Secret.");

  say("\nStep 6 of 6 — Paste the Client ID & Secret here");
  say(
    `     Nothing will be printed back. Both go straight into NodeWarden (${REMY_ID_VAULT_FOLDER})`,
  );
  say("     and your Cloudflare Worker.");
  const clientId = promptClientId();
  const clientSecret = promptClientSecret();
  return { clientId, clientSecret };
}

async function verifyLiveGoogleEnabled() {
  try {
    const res = await fetch(LIVE_CONFIG_URL);
    if (!res.ok) {
      say(`warn could not check ${LIVE_CONFIG_URL} (HTTP ${res.status})`);
      return;
    }
    const cfg = (await res.json()) as { googleEnabled?: boolean };
    if (cfg.googleEnabled) {
      say(`ok   live ${LIVE_CONFIG_URL} reports googleEnabled: true`);
    } else {
      say(
        `warn live ${LIVE_CONFIG_URL} still reports googleEnabled: false (try: bun run deploy && bun run smoke)`,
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
  let clientId = forceWizard ? "" : process.env.GOOGLE_CLIENT_ID?.trim() || "";
  let clientSecret = forceWizard ? "" : process.env.GOOGLE_CLIENT_SECRET?.trim() || "";
  const hasIdOnWorker = /\bGOOGLE_CLIENT_ID\b/.test(onWorker);
  const hasSecretOnWorker = /\bGOOGLE_CLIENT_SECRET\b/.test(onWorker);

  if (
    clientId &&
    clientSecret &&
    hasIdOnWorker &&
    hasSecretOnWorker &&
    !forceSync &&
    !forceWizard
  ) {
    say(
      `ok   GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET already in NodeWarden (${REMY_ID_VAULT_FOLDER}) and on the Worker`,
    );
    await verifyLiveGoogleEnabled();
    say(
      "\nTip: run `bun run setup:google:open` to update URLs or `bun run setup:google -- --wizard` to replace the client.",
    );
    return;
  }

  if (!clientId || !clientSecret || forceWizard) {
    const creds = runGuidedBrowserWizard();
    clientId = creds.clientId;
    clientSecret = creds.clientSecret;

    await vaultSet("GOOGLE_CLIENT_ID", clientId);
    await vaultSet("GOOGLE_CLIENT_SECRET", clientSecret);
    say(
      `ok   stored GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in NodeWarden (${REMY_ID_VAULT_FOLDER})`,
    );
  }

  if (!hasIdOnWorker || forceSync || forceWizard) {
    putSecret("GOOGLE_CLIENT_ID", clientId);
  } else {
    say("ok   GOOGLE_CLIENT_ID already on the Worker");
  }

  if (!hasSecretOnWorker || forceSync || forceWizard) {
    putSecret("GOOGLE_CLIENT_SECRET", clientSecret);
  } else {
    say("ok   GOOGLE_CLIENT_SECRET already on the Worker");
  }

  await verifyLiveGoogleEnabled();
  say(
    `\nDone! Wait ~1 minute for Google to propagate, then test 'Continue with Google' at https://${REMY_ID_PRIMARY_HOST}/sign-in`,
  );
}

await main();
