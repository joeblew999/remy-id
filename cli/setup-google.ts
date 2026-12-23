// `bun run setup:google`: complete guided CLI wizard for dedicated Google OAuth setup.
// No secrets are passed as CLI args or printed.
// - If GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET already exist in NodeWarden (Projects/remy-id),
//   syncs them straight to the Worker (pass `--sync` to force overwrite, `--wizard` to re-run steps).
// - Otherwise walks step-by-step through Google Cloud Console, opening each page and copying
//   every value to the macOS clipboard (⌘V) one at a time, then saves both secrets to NodeWarden
//   (Projects/remy-id), syncs them to the Worker via `void secret put`, and verifies live /api/config.
import {
  REMY_ID_APP_NAME,
  REMY_ID_CLIENT_NAME,
  REMY_ID_ORIGINS,
  REMY_ID_PRIMARY_HOST,
  REMY_ID_VAULT_FOLDER,
  providerRedirectUris,
} from "../src/lib/setup-spec";

const root = `${import.meta.dir}/..`;
const FOLDER = REMY_ID_VAULT_FOLDER;
const REMY_ID_HOST = REMY_ID_PRIMARY_HOST;
const LIVE_CONFIG_URL = `https://${REMY_ID_HOST}/api/config`;
const APP_NAME = REMY_ID_APP_NAME;
const CLIENT_NAME = REMY_ID_CLIENT_NAME;
const ORIGINS = [...REMY_ID_ORIGINS];
const REDIRECT_URIS = providerRedirectUris("google");

function stop(message: string): never {
  console.log(`\n${message}`);
  process.exit(1);
}

function run(cmd: Array<string>, input?: string) {
  const done = Bun.spawnSync(cmd, {
    cwd: root,
    env: process.env,
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
  });
  return { ok: done.exitCode === 0, out: done.stdout.toString(), err: done.stderr.toString() };
}

function workerSecretNames() {
  const listed = run(["bunx", "void", "secret", "list"]);
  if (!listed.ok) {
    stop(`void secret list failed:\n${listed.err.trim()}${listed.out.trim()}`);
  }
  return listed.out;
}

function killTree(pid: number) {
  const children = Bun.spawnSync(["pgrep", "-P", String(pid)]).stdout.toString();
  for (const child of children.split("\n").filter(Boolean)) {
    killTree(Number(child));
  }
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
}

async function vaultSet(name: string, value: string) {
  console.log(`...  storing ${name} in NodeWarden (${FOLDER})`);
  const cleanEnv = { ...process.env, VAULT_VALUE: value, FNOX_NON_INTERACTIVE: "1" };
  const proc = Bun.spawn(["mise", "run", "vault:set", name, "--folder", FOLDER], {
    cwd: root,
    env: cleanEnv,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc.pid);
  }, 60_000);
  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) {
    stop(
      `mise run vault:set ${name} timed out after 60s. Check NodeWarden is unlocked with: mise run vault:unlock`,
    );
  }
  if (code !== 0) {
    stop(`mise run vault:set ${name} failed (exit ${code}).`);
  }
}

function putSecret(name: string, value: string) {
  const put = run(["bunx", "void", "secret", "put", name], value);
  if (!put.ok) {
    stop(`void secret put ${name} failed:\n${put.err.trim()}${put.out.trim()}`);
  }
  console.log(`ok   ${name} synced to the Worker`);
}

function readLine(label: string, hidden = false): string {
  const script = hidden
    ? `printf '%s' "$PROMPT" > /dev/tty; stty -echo < /dev/tty; IFS= read -r val < /dev/tty; stty echo < /dev/tty; printf '\\n' > /dev/tty; printf '%s' "$val"`
    : `printf '%s' "$PROMPT" > /dev/tty; IFS= read -r val < /dev/tty; printf '%s' "$val"`;
  const done = Bun.spawnSync(["sh", "-c", script], {
    env: { ...process.env, PROMPT: label },
    stdin: "inherit",
    stderr: "inherit",
  });
  if (done.exitCode !== 0) {
    stop("Cancelled.");
  }
  return done.stdout.toString().trim();
}

function copyValue(value: string, label: string) {
  if (process.platform === "darwin" && run(["pbcopy"], value).ok) {
    console.log(`     [COPIED] ${label}: ${value}  -> press Cmd+V to paste`);
    return;
  }
  console.log(`     [COPY]   ${label}: ${value}`);
}

function openUrl(url: string, label: string) {
  if (process.platform === "darwin" && run(["open", url]).ok) {
    console.log(`     [OPENED] ${label}: ${url}`);
    return;
  }
  console.log(`     [OPEN]   ${label}: ${url}`);
}

function waitEnter(message = "     Press Enter when ready for the next step... ") {
  readLine(message, false);
}

function firstAdminEmail(): string {
  const raw = process.env.ADMIN_EMAILS?.trim() ?? "";
  const first = raw
    .split(",")
    .map((e) => e.trim())
    .find(Boolean);
  return first ?? "";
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
  console.log("\nGoogle OAuth 2.0 Web client URLs:");
  console.log("  Authorized JavaScript origins:");
  for (const origin of ORIGINS) {
    console.log(`    ${origin}`);
  }
  console.log("  Authorized redirect URIs:");
  for (const uri of REDIRECT_URIS) {
    console.log(`    ${uri}`);
  }
  console.log("");
}

function runCopyOnlyUrisWizard() {
  console.log("\n=== Remy ID — Google OAuth URLs ===");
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
  console.log("\nClick Save in Google Cloud Console (changes can take 1–5 minutes to apply).");
}

function promptClientId(): string {
  while (true) {
    const val = readLine("     Paste Google Client ID: ", false);
    if (!val) {
      console.log(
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
      console.log("     Client Secret cannot be empty. Try again.");
      continue;
    }
    return val;
  }
}

function runGuidedBrowserWizard(): { clientId: string; clientSecret: string } {
  const adminEmail = firstAdminEmail();

  console.log("\n=============================================================");
  console.log("  Remy ID — Guided Google Sign-In Setup (6 short steps)");
  console.log("  We will open each Google page and copy each value for you.");
  console.log("  Just paste with Cmd+V and press Enter to move on.");
  console.log("=============================================================");

  console.log("\nStep 1 of 6 — Create a dedicated Google Cloud project");
  console.log("     Keeping Remy ID in its own project keeps branding and secrets clean.");
  console.log("     (If you already created a 'Remy ID' project, just make sure it is selected.)");
  openUrl("https://console.cloud.google.com/projectcreate", "New GCP Project");
  copyValue(APP_NAME, "Project name");
  waitEnter("     Create/select the project, then press Enter... ");

  console.log("\nStep 2 of 6 — Configure Google Auth Branding (Consent Screen)");
  console.log("     Choose Audience: External (if asked).");
  openUrl("https://console.cloud.google.com/auth/branding", "OAuth Branding");
  copyValue(APP_NAME, "App name");
  waitEnter("     Paste App name, then press Enter to copy your support email... ");
  if (adminEmail) {
    copyValue(adminEmail, "Support & contact email");
    waitEnter("     Paste email in both email fields, click Save, then press Enter... ");
  } else {
    console.log("     Enter your support & contact email, click Save.");
    waitEnter();
  }

  console.log("\nStep 3 of 6 — Create the Web OAuth Client");
  console.log("     Set Application type to: Web application");
  openUrl("https://console.cloud.google.com/auth/clients/create", "Create OAuth Client");
  copyValue(CLIENT_NAME, "Client name");
  waitEnter("     Select 'Web application', paste the name, then press Enter... ");

  console.log("\nStep 4 of 6 — Add Authorized JavaScript origins (2 items)");
  console.log("     Under 'Authorized JavaScript origins', click '+ Add URI' for each:");
  for (let i = 0; i < ORIGINS.length; i++) {
    copyValue(ORIGINS[i], `Origin ${i + 1}/${ORIGINS.length}`);
    waitEnter("     Click '+ Add URI', paste, then press Enter... ");
  }

  console.log("\nStep 5 of 6 — Add Authorized redirect URIs (2 items)");
  console.log("     Under 'Authorized redirect URIs', click '+ Add URI' for each:");
  for (let i = 0; i < REDIRECT_URIS.length; i++) {
    copyValue(REDIRECT_URIS[i], `Redirect URI ${i + 1}/${REDIRECT_URIS.length}`);
    waitEnter("     Click '+ Add URI', paste, then press Enter... ");
  }
  console.log("     Now click 'Create' in Google Cloud Console.");
  console.log("     Google will show a popup with your new Client ID and Client Secret.");

  console.log("\nStep 6 of 6 — Paste the Client ID & Secret here");
  console.log(
    "     Nothing will be printed back. Both go straight into NodeWarden (Projects/remy-id)",
  );
  console.log("     and your Cloudflare Worker.");
  const clientId = promptClientId();
  const clientSecret = promptClientSecret();
  return { clientId, clientSecret };
}

async function verifyLiveGoogleEnabled() {
  try {
    const res = await fetch(LIVE_CONFIG_URL);
    if (!res.ok) {
      console.log(`warn could not check ${LIVE_CONFIG_URL} (HTTP ${res.status})`);
      return;
    }
    const cfg = (await res.json()) as { googleEnabled?: boolean };
    if (cfg.googleEnabled) {
      console.log(`ok   live ${LIVE_CONFIG_URL} reports googleEnabled: true`);
    } else {
      console.log(
        `warn live ${LIVE_CONFIG_URL} still reports googleEnabled: false (try: bun run deploy && bun run smoke)`,
      );
    }
  } catch {
    console.log(`warn could not reach ${LIVE_CONFIG_URL} — run 'bun run smoke' manually.`);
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
    console.log(
      `ok   GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET already in NodeWarden (${FOLDER}) and on the Worker`,
    );
    await verifyLiveGoogleEnabled();
    console.log(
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
    console.log(`ok   stored GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in NodeWarden (${FOLDER})`);
  }

  if (!hasIdOnWorker || forceSync || forceWizard) {
    putSecret("GOOGLE_CLIENT_ID", clientId);
  } else {
    console.log("ok   GOOGLE_CLIENT_ID already on the Worker");
  }

  if (!hasSecretOnWorker || forceSync || forceWizard) {
    putSecret("GOOGLE_CLIENT_SECRET", clientSecret);
  } else {
    console.log("ok   GOOGLE_CLIENT_SECRET already on the Worker");
  }

  await verifyLiveGoogleEnabled();
  console.log(
    `\nDone! Wait ~1 minute for Google to propagate, then test 'Continue with Google' at https://${REMY_ID_HOST}/sign-in`,
  );
}

await main();
