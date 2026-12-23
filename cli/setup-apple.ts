// `bun run setup apple`: idempotent guided CLI wizard for Sign in with Apple setup.
// Generates the ES256 client secret JWT locally from your Apple `.p8` key file (no manual jwt tool needed).
// No private keys or secrets are passed as CLI args or printed.
import { createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  APPLE_JWT_MAX_DAYS,
  APPLE_TRUSTED_ORIGIN,
  REMY_ID_APP_NAME,
  REMY_ID_PRIMARY_HOST,
  REMY_ID_VAULT_FOLDER,
  decodeJwtExp,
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
  stop,
  vaultSet,
  waitEnter,
  workerSecretNames,
} from "./_lib";

const LIVE_CONFIG_URL = `https://${REMY_ID_PRIMARY_HOST}/api/config`;
const DOMAINS = providerDomains();
const REDIRECT_URIS = providerRedirectUris("apple");
const [ID_KEY, SECRET_KEY] = providerSecretNames("apple");

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function generateAppleClientSecretJwt(params: {
  privateKeyPem: string;
  teamId: string;
  keyId: string;
  servicesId: string;
  daysValid?: number;
}): string {
  const days = Math.min(Math.max(params.daysValid ?? APPLE_JWT_MAX_DAYS, 1), APPLE_JWT_MAX_DAYS);
  const now = Math.floor(Date.now() / 1000);
  const exp = now + days * 86_400;
  const header = base64url(JSON.stringify({ alg: "ES256", kid: params.keyId }));
  const payload = base64url(
    JSON.stringify({
      iss: params.teamId,
      iat: now,
      exp,
      aud: APPLE_TRUSTED_ORIGIN,
      sub: params.servicesId,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signer = createSign("SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign({
    key: params.privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64url(signature)}`;
}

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

function promptRequired(label: string, hidden = false): string {
  while (true) {
    const val = readLine(label, hidden);
    if (!val) {
      say("     Value cannot be empty. Please try again.");
      continue;
    }
    return val;
  }
}

function promptAppleSecret(servicesId: string): string {
  const mode = readLine(
    "     Generate ES256 JWT locally from your .p8 file? [Y/n]: ",
    false,
  ).toLowerCase();
  if (mode === "n") {
    const manual = promptRequired(`     Paste client secret JWT (${SECRET_KEY}, hidden): `, true);
    if (decodeJwtExp(manual) === null) {
      say("     warn value does not look like a signed JWT with an exp claim.");
    }
    return manual;
  }

  const rawPath = promptRequired("     Path to downloaded AuthKey_*.p8 file: ", false);
  const expanded = rawPath.startsWith("~/")
    ? resolve(process.env.HOME ?? "", rawPath.slice(2))
    : resolve(rawPath);
  if (!existsSync(expanded)) {
    stop(`File not found: ${expanded}`);
  }
  const privateKeyPem = readFileSync(expanded, "utf8");
  const teamId = promptRequired("     Apple Team ID (10 characters): ", false).toUpperCase();
  const keyId = promptRequired(
    "     Apple Key ID (10 characters from AuthKey_<ID>.p8): ",
    false,
  ).toUpperCase();
  const jwt = generateAppleClientSecretJwt({
    privateKeyPem,
    teamId,
    keyId,
    servicesId,
    daysValid: APPLE_JWT_MAX_DAYS,
  });
  const expMs = decodeJwtExp(jwt);
  if (expMs === null) {
    stop("Generated JWT failed sanity check (missing exp claim).");
  }
  const expDate = new Date(expMs).toISOString().slice(0, 10);
  say(
    `ok   generated ${APPLE_JWT_MAX_DAYS}-day ES256 client secret JWT locally (expires ${expDate})`,
  );
  return jwt;
}

function runGuidedBrowserWizard(): { clientId: string; clientSecret: string } {
  say("\n=============================================================");
  say("  Remy ID — Guided Sign in with Apple Setup (4 short steps)");
  say("  Generates the 180-day ES256 JWT locally from your .p8 key.");
  say("=============================================================");

  say("\nStep 1 of 4 — Register a Services ID");
  say("     Create a Services ID, enable Sign in with Apple, and note its identifier.");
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

  say("\nStep 3 of 4 — Download a Sign in with Apple Key (.p8)");
  say("     Enable Sign in with Apple on the key and download AuthKey_<KEY_ID>.p8.");
  openUrl("https://developer.apple.com/account/resources/authkeys/list", "Apple Developer Keys");
  copyValue(`${REMY_ID_APP_NAME} OAuth`, "Key name");
  waitEnter("     Once the .p8 file is downloaded, press Enter... ");

  say(`\nStep 4 of 4 — Generate JWT & save ${ID_KEY} / ${SECRET_KEY}`);
  say(
    `     Nothing sensitive is printed. Both go straight into NodeWarden (${REMY_ID_VAULT_FOLDER})`,
  );
  say("     and your Cloudflare Worker.");
  const clientId = promptRequired(`     Paste Services ID (${ID_KEY}): `, false);
  const clientSecret = promptAppleSecret(clientId);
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
    const expMs = decodeJwtExp(clientSecret);
    const daysMsg =
      expMs !== null ? ` (JWT expires in ${Math.floor((expMs - Date.now()) / 86_400_000)}d)` : "";
    say(
      `ok   ${ID_KEY} and ${SECRET_KEY} already in NodeWarden (${REMY_ID_VAULT_FOLDER}) and on the Worker${daysMsg}`,
    );
    await verifyLiveAppleEnabled();
    say(
      "\nTip: run `bun run setup apple -- --open` to update URLs or `bun run setup apple -- --wizard` to rotate the JWT.",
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
