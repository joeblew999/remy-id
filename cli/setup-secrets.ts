// `bun run setup:secrets`: idempotent setup for remy-id secrets.
// Generates BETTER_AUTH_SECRET automatically if missing, stores it in NodeWarden
// (Projects/remy-id), and pipes it straight into `void secret put` on stdin — never printed.
// Pass `--admin you@example.com` once to store and push ADMIN_EMAILS too.
import { REMY_ID_VAULT_FOLDER } from "../src/lib/setup-spec";
import { putSecret, say, vaultSet, workerSecretNames } from "./_lib";

function randomSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64");
}

function flagValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const forceSync = process.argv.includes("--sync");
  const onWorker = workerSecretNames();

  // 1. BETTER_AUTH_SECRET — generate once, keep in NodeWarden, pipe straight to Cloudflare.
  const hasAuthOnWorker = /\bBETTER_AUTH_SECRET\b/.test(onWorker);
  const existingAuth = process.env.BETTER_AUTH_SECRET?.trim();
  if (existingAuth && hasAuthOnWorker && !forceSync) {
    say(
      `ok   BETTER_AUTH_SECRET already in NodeWarden (${REMY_ID_VAULT_FOLDER}) and on the Worker`,
    );
  } else {
    const secret = existingAuth || randomSecret();
    if (!existingAuth) {
      await vaultSet("BETTER_AUTH_SECRET", secret);
      say(`ok   generated and stored BETTER_AUTH_SECRET in NodeWarden (${REMY_ID_VAULT_FOLDER})`);
    }
    putSecret("BETTER_AUTH_SECRET", secret);
  }

  // 2. ADMIN_EMAILS — from `--admin <email>` or existing NodeWarden value.
  const adminArg = flagValue("--admin")?.trim();
  const adminVal = adminArg || process.env.ADMIN_EMAILS?.trim();
  const hasAdminOnWorker = /\bADMIN_EMAILS\b/.test(onWorker);
  if (adminVal) {
    if (adminArg) {
      await vaultSet("ADMIN_EMAILS", adminVal);
      say(`ok   stored ADMIN_EMAILS in NodeWarden (${REMY_ID_VAULT_FOLDER})`);
    }
    if (!hasAdminOnWorker || adminArg || forceSync) {
      putSecret("ADMIN_EMAILS", adminVal);
    } else {
      say("ok   ADMIN_EMAILS already on the Worker");
    }
  } else if (!hasAdminOnWorker) {
    say("skip ADMIN_EMAILS not set yet (run: bun run setup:secrets -- --admin you@example.com)");
  } else {
    say("ok   ADMIN_EMAILS already on the Worker");
  }

  // 3. Optional Turnstile keys — from flags or existing NodeWarden values.
  const optionalPairs: Array<{ name: string; flag: string }> = [
    { name: "TURNSTILE_SITE_KEY", flag: "--turnstile-site" },
    { name: "TURNSTILE_SECRET_KEY", flag: "--turnstile-secret" },
  ];
  for (const { name, flag } of optionalPairs) {
    const argVal = flagValue(flag)?.trim();
    const val = argVal || process.env[name]?.trim();
    const hasOnWorker = new RegExp(`\\b${name}\\b`).test(onWorker);
    if (val) {
      if (argVal) {
        await vaultSet(name, val);
        say(`ok   stored ${name} in NodeWarden (${REMY_ID_VAULT_FOLDER})`);
      }
      if (!hasOnWorker || argVal || forceSync) {
        putSecret(name, val);
      } else {
        say(`ok   ${name} already on the Worker`);
      }
    } else if (!hasOnWorker) {
      say(`skip ${name} not set (optional; pass ${flag} <value> to enable Turnstile)`);
    } else {
      say(`ok   ${name} already on the Worker`);
    }
  }
}

await main();
