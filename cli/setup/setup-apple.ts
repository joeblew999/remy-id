// `bun run setup apple`: guided CLI wizard for Sign in with Apple (organisation team only: Apple
// user ids are team-scoped, so never switch it on for another team).
// Steps come from src/lib/setup-providers.ts (appleGuide), the same steps /admin/setup shows.
// Remy ID keeps the key, not a client secret: the Worker mints a short ES256 client secret from it
// (server/lib/apple-protocol.ts), so nothing expires or needs rotating except the key itself.
//
//   bun run setup apple                    in sync? probe Apple; else store what NodeWarden has
//   bun run setup apple -- --wizard        walk the console steps, then import Team ID, Key ID,
//                                          the AuthKey_<KEY_ID>.p8 file and the Services ID
//   bun run setup apple -- --sync          NodeWarden → Worker (all Apple values)
//   bun run setup apple -- --open          copy the domains and return URLs one by one
//   bun run setup apple -- --probe         ask Apple whether it accepts NodeWarden's values
//   bun run setup apple -- --calibrate     day 7, once: check this repo's probe against real Apple
//
// The apps (native Sign in with Apple on iPhone) are not Apple settings: `bun run setup app add`
// registers each one, and `bun run setup app check <appId>` asks Apple about its bundle ID.
//
// The .p8 is read, never printed: only its thumbprint. No secrets as CLI args.
import { existsSync, readFileSync } from "node:fs";
import {
  appleKeyThumbprint,
  probeAppleClientSecret,
  probeAppleSetup,
  readAppleSettings,
  createAppleClientSecret,
} from "../../server/lib/auth/apple-protocol";
import type { AppleSettings } from "../../server/lib/auth/apple-protocol";
import { appleGuide } from "../../server/lib/setup/setup-providers";
import type { GuideStep } from "../../server/lib/setup/setup-providers";
import {
  providerDomains,
  providerRedirectUris,
  providerSecretNames,
} from "../../server/lib/setup/setup-spec";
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
import { prepareAppleImport } from "./apple-import";
import { readLiveConfig } from "../lib/live-config";
import { requireWorkerSecretNames } from "../cloudflare/worker-state";

// The target the runner picked (`-- --target staging`): its origins, NodeWarden folder and Worker.
const SITE = cliSite();
const LIVE_ORIGIN = remyIdOrigin();
const DOMAINS = providerDomains(SITE);
const REDIRECT_URIS = providerRedirectUris("apple", SITE);
const REQUIRED = providerSecretNames("apple");
const FILES = { exists: existsSync, read: (path: string) => readFileSync(path, "utf8") };

function vaultEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of REQUIRED) {
    const value = process.env[name]?.trim();
    if (value) {
      env[name] = value;
    }
  }
  return env;
}

function hasOnWorker(onWorker: string, name: string): boolean {
  return new RegExp(String.raw`\b${name}\b`).test(onWorker);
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

async function runCopyOnlyUrisWizard() {
  say("\n=== Remy ID — Sign in with Apple URLs ===");
  openUrl(
    "https://developer.apple.com/account/resources/identifiers/list/serviceId",
    "Apple Developer Services IDs",
  );
  printSummaryUrls();
  for (const domain of DOMAINS) {
    copyValue(domain, "Domain");
    await waitEnter("     Paste in Apple Developer, then press Enter... ");
  }
  for (const uri of REDIRECT_URIS) {
    copyValue(uri, "Return URL");
    await waitEnter("     Paste in Apple Developer, then press Enter... ");
  }
  say("\nClick Save & Continue in Apple Developer.");
}

async function promptRequired(label: string): Promise<string> {
  while (true) {
    const val = await readLine(label, false);
    if (val) {
      return val;
    }
    say("     Value cannot be empty. Please try again.");
  }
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

function secretWords(result: string): string {
  return result === "valid"
    ? "Apple accepts the client secret"
    : result === "invalid_client"
      ? "Apple refuses the client secret (invalid_client)"
      : result === "bad_key"
        ? "the key can't sign"
        : "Apple didn't answer";
}

/** Asks Apple about these values; true when web sign-in should work (apps: `setup app check`). */
async function probe(settings: AppleSettings): Promise<boolean> {
  say(
    `...  asking Apple about ${settings.servicesId} (Team ${settings.teamId}, Key ${settings.keyId})`,
  );
  let ok = true;
  for (const redirectUri of REDIRECT_URIS) {
    const result = await probeAppleSetup({ settings, redirectUri, now: Date.now() }, {});
    if (result.warning) {
      ok = false;
      say(`warn ${redirectUri}: ${result.warning}`);
    } else {
      say(`ok   ${redirectUri}: sign-in ${result.authorize}, ${secretWords(result.secret)}`);
    }
  }
  return ok;
}

/** The import: Team ID, Key ID, .p8, Services ID → checked values; never the key. */
async function promptImport() {
  while (true) {
    const result = await prepareAppleImport(
      {
        teamId: await promptRequired("     Apple Team ID (10 characters, Membership details): "),
        keyId: await promptRequired("     Key ID (10 characters, from AuthKey_<KEY_ID>.p8): "),
        p8Path: await promptRequired("     Path to the downloaded AuthKey_<KEY_ID>.p8: "),
        servicesId: await promptRequired("     Services ID identifier (not the App ID): "),
      },
      FILES,
    );
    if (result.ok) {
      say(`ok   key checked (P-256), thumbprint ${result.thumbprint}`);
      for (const warning of result.warnings) {
        say(`warn ${warning}`);
      }
      return result;
    }
    for (const problem of result.problems) {
      say(`err  ${problem}`);
    }
    say("     Try again (Ctrl+C to stop).");
  }
}

async function store(values: ReadonlyArray<[string, string]>, onWorker: string, force: boolean) {
  for (const [name, value] of values) {
    if (process.env[name]?.trim() !== value) {
      await vaultSet(name, value);
    }
  }
  say(`ok   Apple values in ${cliVault().place}`);
  for (const [name, value] of values) {
    if (force || !hasOnWorker(onWorker, name)) {
      await putSecret(name, value);
    } else {
      say(`ok   ${name} already on the Worker`);
    }
  }
}

async function verifyLiveAppleEnabled() {
  const live = await readLiveConfig(LIVE_ORIGIN);
  if (!live.ok) {
    say(
      `warn could not check ${LIVE_ORIGIN}'s public config (${live.problem}): run '${targetCmd("bun run smoke")}'.`,
    );
  } else if (live.config.appleEnabled) {
    say(`ok   live ${LIVE_ORIGIN} reports appleEnabled: true`);
  } else {
    say(
      `warn live ${LIVE_ORIGIN} still reports appleEnabled: false (try: ${targetCmd("bun run smoke")})`,
    );
  }
}

async function runWizard(onWorker: string) {
  // A person works through Apple Developer here: there is no flag to answer it for them.
  requireAnswerable("The Apple Developer steps");
  const steps = appleGuide(SITE);
  say("\n=============================================================");
  say(`  Remy ID — Sign in with Apple (${steps.length} steps, organisation team only)`);
  say(`  Same steps as /admin/setup. The key stays in ${cliVault().name} and on`);
  say("  the Worker; Remy ID mints its own short-lived client secrets.");
  say("=============================================================");
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    say(`\nStep ${i + 1} of ${steps.length} — ${step.title}`);
    say(`     ${step.description}`);
    if (step.kind === "save") {
      const imported = await promptImport();
      const accepted = await probe(imported.settings);
      if (
        !accepted &&
        (await readLine("     Store these values anyway? [y/N]: ", false)).toLowerCase() !== "y"
      ) {
        stop("Nothing stored. Fix the step Apple refused and run this again.");
      }
      await store(imported.values, onWorker, true);
      say(`     The downloaded .p8 can go now: ${cliVault().name} keeps it.`);
      say(
        `     Apps (Sign in with Apple on iPhone): ${targetCmd("bun run setup app add <appId> --name <name> --ios <bundle id>")}`,
      );
      return;
    }
    await walkBrowserStep(step);
  }
  stop("Apple guide has no save step.");
}

/**
 * Day 7, once, with the real key: checks the assumptions the probe rests on (observed anonymously
 * against appleid.apple.com, but never with a real key). Exits 1 if Apple behaves differently.
 */
async function calibrate(settings: AppleSettings) {
  const redirectUri = REDIRECT_URIS[0];
  const now = Date.now();
  const real = await createAppleClientSecret(settings, settings.servicesId, {
    now,
    ttlSeconds: 300,
  });
  const wrongKid = await createAppleClientSecret(
    { ...settings, keyId: settings.keyId === "ZZZZZZZZZZ" ? "YYYYYYYYYY" : "ZZZZZZZZZZ" },
    settings.servicesId,
    { now, ttlSeconds: 300 },
  );
  const checks: Array<[string, string, string]> = [
    [
      "real key, Apple-shaped unknown code",
      "valid",
      await probeAppleClientSecret({
        clientId: settings.servicesId,
        clientSecret: real.token,
        redirectUri,
      }),
    ],
    [
      "wrong Key ID (negative control)",
      "invalid_client",
      await probeAppleClientSecret({
        clientId: settings.servicesId,
        clientSecret: wrongKid.token,
        redirectUri,
      }),
    ],
    [
      "full setup probe",
      "accepted",
      (await probeAppleSetup({ settings, redirectUri, now }, {})).authorize,
    ],
  ];
  let ok = true;
  for (const [label, want, got] of checks) {
    const pass = want === got;
    ok &&= pass;
    say(`${pass ? "ok  " : "FAIL"} ${label}: expected ${want}, Apple said ${got}`);
  }
  if (!ok) {
    stop(
      "Apple doesn't behave as src/lib/apple-protocol.ts expects. A brand-new key can take a few minutes: wait 10 minutes and run --calibrate again; if it still fails, fix the probe before relying on `bun run doctor`.",
    );
  }
  say("ok   the probe's assumptions hold for this team");
}

async function main() {
  const argv = new Set(process.argv.slice(2));
  const flag = (name: string) => argv.has(name);
  if (flag("--open") || flag("--uris")) {
    await runCopyOnlyUrisWizard();
    return;
  }
  const onWorker = await requireWorkerSecretNames();
  if (flag("--wizard")) {
    await runWizard(onWorker);
    await verifyLiveAppleEnabled();
    say(`\nDone! Test 'Continue with Apple' at ${LIVE_ORIGIN}/sign-in`);
    return;
  }

  const env = vaultEnv();
  const settings = readAppleSettings(env);
  if (flag("--probe") || flag("--calibrate")) {
    if (!settings) {
      stop(
        `${cliVault().place} has no complete Apple values: ${targetCmd("bun run setup apple -- --wizard")}`,
      );
    }
    if (flag("--calibrate")) {
      await calibrate(settings);
    } else if (!(await probe(settings))) {
      process.exitCode = 1;
    }
    return;
  }
  if (!settings) {
    say(`...  ${cliVault().place} has no complete Apple values: starting the wizard`);
    await runWizard(onWorker);
    await verifyLiveAppleEnabled();
    return;
  }

  const values = Object.entries(env);
  const inSync = values.every(([name]) => hasOnWorker(onWorker, name));
  if (inSync && !flag("--sync")) {
    say(`ok   Apple values in ${cliVault().place} and on the Worker`);
  } else {
    await store(values, onWorker, flag("--sync"));
  }
  say(`ok   key thumbprint ${(await appleKeyThumbprint(settings.privateKeyPem)) ?? "?"}`);
  await probe(settings);
  await verifyLiveAppleEnabled();
  say(
    `\nTip: \`${targetCmd("bun run setup apple -- --open")}\` re-copies the URLs; \`-- --wizard\` imports a new key (rotation).`,
  );
}

await main();
