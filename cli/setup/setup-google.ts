// `bun run setup google`: complete guided CLI wizard for dedicated Google OAuth setup.
// Steps come from src/lib/setup-providers.ts (googleGuide) — the same steps /admin/setup shows.
// No secrets are passed as CLI args or printed.
// On the target the runner picked (`-- --target staging`): its origins, its own OAuth client (named
// after its Worker), its NodeWarden folder, its Worker.
// - If GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET already exist in the target's NodeWarden folder,
//   syncs them straight to the Worker (pass `--sync` to force overwrite, `--wizard` to re-run steps).
// - Otherwise walks step-by-step through Google Cloud Console, opening each page and copying
//   every value to the clipboard on macOS (printed elsewhere) one at a time, then saves both secrets
//   to the secrets store, syncs them to the Worker via `void secret put`, and verifies live
//   public.config.
import { existsSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import {
  GOOGLE_PROJECT_ID_DEFAULT,
  googleGuide,
  googleProbeWarning,
  googleSecretWarning,
  probeGoogleAuthorize,
  probeGoogleClientSecret,
} from "../../server/lib/setup/setup-providers";
import type { GuideStep } from "../../server/lib/setup/setup-providers";
import { providerRedirectUris } from "../../server/lib/setup/setup-spec";
import {
  cliSite,
  cliVault,
  copyValue,
  openUrl,
  putSecret,
  readLine,
  requireAnswerable,
  remyIdOrigin,
  say,
  stop,
  targetCmd,
  vaultSet,
  waitEnter,
} from "../lib/_lib";
import { readLiveConfig } from "../lib/live-config";
import { requireWorkerSecretNames } from "../cloudflare/worker-state";

const SITE = cliSite();
const LIVE_ORIGIN = remyIdOrigin();
const ORIGINS = [...SITE.origins];
const REDIRECT_URIS = providerRedirectUris("google", SITE);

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

async function runCopyOnlyUrisWizard() {
  say("\n=== Remy ID — Google OAuth URLs ===");
  const clientStep = googleGuide(SITE).find((step) => step.id === "google-client");
  const existing = existingClientUrl();
  openUrl(
    existing ?? clientStep?.actionUrl ?? "https://console.cloud.google.com/auth/clients",
    "Google Cloud Console",
  );
  printSummaryUrls();
  for (const field of clientStep?.fields ?? []) {
    if (field.label.startsWith("JS origin") || field.label.startsWith("Redirect URI")) {
      copyValue(field.value, field.label);
      await waitEnter("     Paste in Google Cloud Console, then press Enter... ");
    }
  }
  say("\nClick Save in Google Cloud Console (changes can take 1–5 minutes to apply).");
}

async function promptClientId(): Promise<string> {
  while (true) {
    const val = await readLine("     Paste Google Client ID: ", false);
    if (!val) {
      say(
        "     Client ID cannot be empty. Copy it from the Google OAuth client popup and try again.",
      );
      continue;
    }
    if (!val.endsWith(".apps.googleusercontent.com")) {
      const answer = await readLine(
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

async function promptClientSecret(): Promise<string> {
  while (true) {
    const val = await readLine("     Paste Google Client Secret (hidden): ", true);
    if (!val) {
      say("     Client Secret cannot be empty. Try again.");
      continue;
    }
    return val;
  }
}

// ── Google's "Download JSON" file ─────────────────────────────────────────────
// The client secret is shown once, in the "OAuth client created" dialog. Importing the downloaded
// JSON keeps it off the screen and the clipboard, and lets us reject the wrong client type.

interface GoogleClientFile {
  path: string;
  clientId: string;
  clientSecret: string;
  projectId: string | null;
}

/** The top level of the JSON: `web` for a Web application client, `installed` for a Desktop one. */
const GoogleClientJsonSchema = z.object({
  installed: z.unknown().optional(),
  web: z.unknown().optional(),
});

/** The `web` block Remy ID needs; the lists and project are only checked, so a bad one is dropped. */
const GoogleWebClientSchema = z.object({
  client_id: z.string(),
  client_secret: z.string().min(1),
  redirect_uris: z.array(z.string()).catch([]),
  javascript_origins: z.array(z.string()).catch([]),
  project_id: z.string().nullable().catch(null),
});

/**
 * The folder browsers download to: XDG_DOWNLOAD_DIR on Linux when set, else ~/Downloads (macOS,
 * Windows and most Linux desktops); null when there is none, and then only a typed path is read.
 */
function downloadsDir(): string | null {
  const xdg = process.platform === "linux" ? process.env.XDG_DOWNLOAD_DIR?.trim() : undefined;
  const dir = xdg || join(homedir(), "Downloads");
  return existsSync(dir) ? dir : null;
}

function latestDownloadedClientJson(): string | null {
  const dir = downloadsDir();
  if (!dir) {
    return null;
  }
  try {
    const files = readdirSync(dir)
      .filter((name) => /^client_secret_.*\.json$/.test(name))
      .map((name) => join(dir, name))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return files[0] ?? null;
  } catch {
    return null;
  }
}

function readClientJson(rawPath: string): GoogleClientFile {
  const path = rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : resolve(rawPath);
  if (!existsSync(path)) {
    stop(`File not found: ${path}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    stop(`${path} is not valid JSON.`);
  }
  const file = GoogleClientJsonSchema.safeParse(data);
  if (file.success && file.data.installed !== undefined) {
    stop(
      "This JSON is for a Desktop app client. Remy ID needs a Web application client: create one with Application type 'Web application'.",
    );
  }
  const web = GoogleWebClientSchema.safeParse(file.success ? file.data.web : undefined);
  if (!web.success) {
    stop(`${path} has no web.client_id / web.client_secret — is it Google's OAuth client JSON?`);
  }
  const redirects = web.data.redirect_uris;
  const origins = web.data.javascript_origins;
  for (const uri of REDIRECT_URIS.filter((u) => !redirects.includes(u))) {
    say(`warn client is missing redirect URI ${uri} (add it in Google Cloud)`);
  }
  for (const origin of ORIGINS.filter((o) => !origins.includes(o))) {
    say(`warn client is missing JavaScript origin ${origin} (add it in Google Cloud)`);
  }
  return {
    path,
    clientId: web.data.client_id,
    clientSecret: web.data.client_secret,
    projectId: web.data.project_id,
  };
}

/**
 * Once the secret is safely in the store: on macOS the downloaded file goes to the Trash; elsewhere
 * (no Trash this CLI can rely on) it says where the file is, so the person deletes it.
 */
function trashClientJson(path: string) {
  const trash = process.platform === "darwin" ? join(homedir(), ".Trash") : null;
  if (trash && existsSync(trash)) {
    try {
      renameSync(path, join(trash, `${Date.now()}-${basename(path)}`));
      say(`ok   moved ${basename(path)} to the Trash (the secret now lives in ${cliVault().name})`);
      return;
    } catch {
      // Said below.
    }
  }
  say(
    `warn ${path} still holds the client secret (now kept in ${cliVault().name}): delete that file yourself`,
  );
}

async function promptCredentials(): Promise<{
  clientId: string;
  clientSecret: string;
  jsonPath: string | null;
}> {
  const latest = latestDownloadedClientJson();
  const answer = (
    await readLine(
      latest
        ? `     Downloaded client JSON [${latest}] (or type "paste"): `
        : "     Path to the downloaded client JSON (or press Enter to paste the ID and secret): ",
      false,
    )
  ).trim();
  if (answer === "paste" || (!answer && !latest)) {
    return {
      clientId: await promptClientId(),
      clientSecret: await promptClientSecret(),
      jsonPath: null,
    };
  }
  const file = readClientJson(answer || (latest ?? ""));
  say(
    `ok   read Web client ${file.clientId.split("-")[0]}-…${file.projectId ? ` (project ${file.projectId})` : ""}`,
  );
  return { clientId: file.clientId, clientSecret: file.clientSecret, jsonPath: file.path };
}

/** Walks one console step: open its page, then copy each field to the clipboard in turn. */
async function walkBrowserStep(step: GuideStep) {
  if (step.actionUrl && step.actionLabel) {
    openUrl(step.actionUrl, step.actionLabel);
  }
  if (step.fields.length === 0) {
    await waitEnter("     Done? Press Enter... ");
    return;
  }
  for (const field of step.fields) {
    copyValue(field.value, field.label);
    await waitEnter("     Paste it, then press Enter... ");
  }
}

async function runGuidedBrowserWizard(): Promise<{
  clientId: string;
  clientSecret: string;
  jsonPath: string | null;
}> {
  // A person works through Google's console here; an unattended run imports the client JSON instead.
  requireAnswerable(
    "The Google Cloud console steps",
    targetCmd("bun run setup google -- --from-json <client_secret.json>"),
  );
  const contactEmail = firstAdminEmail() || null;
  let steps = googleGuide(SITE, { contactEmail });

  say("\n=============================================================");
  say(`  Remy ID — Guided Google Sign-In Setup (${steps.length} steps)`);
  say("  Same steps as /admin/setup. We open each Google page and copy");
  say("  each value for you (printed where there is no clipboard): paste it");
  say("  and press Enter to move on.");
  say("=============================================================");

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    say(`\nStep ${i + 1} of ${steps.length} — ${step.title}`);
    say(`     ${step.description}`);

    if (step.kind === "save") {
      return await promptCredentials();
    }

    await walkBrowserStep(step);

    if (step.id === "google-project") {
      const entered = (
        await readLine(
          `     Exact Project ID from Google Cloud [${GOOGLE_PROJECT_ID_DEFAULT}]: `,
          false,
        )
      ).trim();
      const projectId = entered || GOOGLE_PROJECT_ID_DEFAULT;
      say(`     Using GCP project: ${projectId}`);
      // Later steps link into this project.
      steps = googleGuide(SITE, { projectId, contactEmail });
    }
  }
  stop("Google guide has no save step.");
}

/** Right after saving: does Google accept this client + our redirect URI? Retries while Google propagates. */
async function verifyGoogleAccepts(clientId: string, clientSecret: string) {
  const redirect = REDIRECT_URIS[0];
  // The secret is checked once: Google knows it as soon as the client exists.
  const secret = await probeGoogleClientSecret(clientId, clientSecret, redirect);
  if (secret === "valid") {
    say("ok   Google accepts the client secret (token endpoint)");
  } else {
    say(`warn ${googleSecretWarning(secret) ?? "could not check the client secret with Google"}`);
  }
  for (let attempt = 1; attempt <= 6; attempt++) {
    const result = await probeGoogleAuthorize(clientId, redirect);
    if (result === "accepted") {
      say(`ok   Google accepts the client and redirect URI ${redirect}`);
      return;
    }
    if (attempt < 6) {
      say(
        `...  Google says ${result}; settings can take a few minutes to apply — retrying in 30s (${attempt}/5)`,
      );
      await Bun.sleep(30_000);
    } else {
      say(`warn ${googleProbeWarning(result) ?? result}`);
      say(`     Re-check the client in Google Cloud, then run \`${targetCmd("bun run doctor")}\`.`);
    }
  }
}

/** New Worker secrets take a few seconds to reach every edge location: poll before warning. */
async function verifyLiveGoogleEnabled() {
  const attempts = 6;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const live = await readLiveConfig(LIVE_ORIGIN);
    if (live.ok && live.config.googleEnabled) {
      say(`ok   live ${LIVE_ORIGIN} reports googleEnabled: true`);
      return;
    }
    if (attempt < attempts) {
      await Bun.sleep(5000);
    }
  }
  say(
    `warn live ${LIVE_ORIGIN} still reports googleEnabled: false after 30s — run '${targetCmd("bun run doctor")}'.`,
  );
}

async function main() {
  const forceSync = process.argv.includes("--sync");
  const forceWizard = process.argv.includes("--wizard");
  const openOnly = process.argv.includes("--open") || process.argv.includes("--uris");

  if (openOnly) {
    await runCopyOnlyUrisWizard();
    return;
  }

  // Non-interactive import of Google's downloaded client JSON (path, or newest ~/Downloads/client_secret_*.json).
  const jsonFlag = process.argv.indexOf("--from-json");
  if (jsonFlag >= 0) {
    const next = process.argv[jsonFlag + 1];
    const path = next && !next.startsWith("--") ? next : latestDownloadedClientJson();
    if (!path) {
      stop(
        `No client JSON given and none found in ${downloadsDir() ?? "a Downloads folder"} (client_secret_*.json): name it, --from-json <path>.`,
      );
    }
    const file = readClientJson(path);
    say(`ok   read Web client ${file.clientId.split("-")[0]}-… from ${basename(file.path)}`);
    await vaultSet("GOOGLE_CLIENT_ID", file.clientId);
    await vaultSet("GOOGLE_CLIENT_SECRET", file.clientSecret);
    say(`ok   stored GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in ${cliVault().place}`);
    await putSecret("GOOGLE_CLIENT_ID", file.clientId);
    await putSecret("GOOGLE_CLIENT_SECRET", file.clientSecret);
    trashClientJson(file.path);
    await verifyGoogleAccepts(file.clientId, file.clientSecret);
    await verifyLiveGoogleEnabled();
    return;
  }

  const onWorker = await requireWorkerSecretNames();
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
      `ok   GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET already in ${cliVault().place} and on the Worker`,
    );
    await verifyLiveGoogleEnabled();
    say(
      `\nTip: run \`${targetCmd("bun run setup google -- --open")}\` to update URLs or \`${targetCmd("bun run setup google -- --wizard")}\` to replace the client.`,
    );
    return;
  }

  let jsonPath: string | null = null;
  if (!clientId || !clientSecret || forceWizard) {
    const creds = await runGuidedBrowserWizard();
    clientId = creds.clientId;
    clientSecret = creds.clientSecret;
    jsonPath = creds.jsonPath;

    await vaultSet("GOOGLE_CLIENT_ID", clientId);
    await vaultSet("GOOGLE_CLIENT_SECRET", clientSecret);
    say(`ok   stored GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in ${cliVault().place}`);
  }

  if (!hasIdOnWorker || forceSync || forceWizard) {
    await putSecret("GOOGLE_CLIENT_ID", clientId);
  } else {
    say("ok   GOOGLE_CLIENT_ID already on the Worker");
  }

  if (!hasSecretOnWorker || forceSync || forceWizard) {
    await putSecret("GOOGLE_CLIENT_SECRET", clientSecret);
  } else {
    say("ok   GOOGLE_CLIENT_SECRET already on the Worker");
  }

  if (jsonPath) {
    trashClientJson(jsonPath);
  }
  await verifyGoogleAccepts(clientId, clientSecret);
  await verifyLiveGoogleEnabled();
  say(
    `\nDone! Wait ~1 minute for Google to propagate, then test 'Continue with Google' at ${LIVE_ORIGIN}/sign-in`,
  );
}

await main();
