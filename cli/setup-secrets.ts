// `bun run setup secrets` (= `bun run setup:secrets`): idempotent setup for remy-id's core secrets.
// Generates BETTER_AUTH_SECRET automatically if missing, stores it in NodeWarden
// (Projects/remy-id), and pipes it straight into `void secret put` on stdin — never printed.
// ADMIN_EMAILS comes from `--admin a@x,b@y`, NodeWarden, or (in a terminal) a prompt.
//   -- --sync                         re-push NodeWarden's values to the Worker (same values: sessions survive)
//   -- --remove [--yes] [--keep-vault] tear core secrets down (cli/core-secrets.ts)
// After changing the production Worker it waits until the live Worker answers again and the
// signed CLI door accepts the secret.
import { REMY_ID_VAULT_FOLDER } from "../src/lib/setup-spec";
import {
  adminRpc,
  isProductionTarget,
  putSecret,
  readLine,
  say,
  vaultSet,
  workerSecretNames,
} from "./_lib";
import { removeCoreSecrets, waitForHealth } from "./core-secrets";

function randomSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64");
}

function flagValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

/** Comma-separated emails, trimmed and lower-cased; null if any entry isn't an email. */
function parseAdminEmails(raw: string): string | null {
  const emails = raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (emails.length === 0 || emails.some((e) => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(e))) {
    return null;
  }
  return emails.join(",");
}

/** Asks for ADMIN_EMAILS in a terminal; undefined when there's no terminal to ask in. */
function promptAdminEmails(): string | undefined {
  if (!process.stdin.isTTY) {
    return undefined;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = readLine("     ADMIN_EMAILS (comma-separated admin emails): ");
    const parsed = parseAdminEmails(answer);
    if (parsed) {
      return parsed;
    }
    say("     That doesn't look like a list of emails, e.g. you@example.com,ops@example.com");
  }
  return undefined;
}

/** Live proof after a change: the Worker serves again and accepts this CLI's signed requests. */
async function verifyLive() {
  const up = await waitForHealth((status) => status === 200, 20);
  if (!up.ok) {
    say(`warn live /health answers HTTP ${up.status ?? "?"}; check again with: bun run doctor`);
    return;
  }
  try {
    const status = await adminRpc().setup.status({});
    const row = status.readiness.find((r) => r.id === "core-secrets");
    say(
      `ok   live: Worker answers again, signed CLI accepted · ${row?.label ?? "Core secrets"} — ${row?.status ?? "?"}${row ? ` (${row.detail})` : ""}`,
    );
  } catch (error) {
    say(
      `warn live Worker answers, but the signed CLI request failed (${error instanceof Error ? error.message : String(error)}); check: bun run doctor`,
    );
  }
}

async function main() {
  if (process.argv.includes("--remove")) {
    await removeCoreSecrets({
      yes: process.argv.includes("--yes"),
      keepVault: process.argv.includes("--keep-vault"),
    });
    return;
  }
  const forceSync = process.argv.includes("--sync");
  const onWorker = workerSecretNames();
  let changedCore = false;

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
      // The signed CLI door (verifyLive) must sign with the new secret.
      process.env.BETTER_AUTH_SECRET = secret;
    }
    putSecret("BETTER_AUTH_SECRET", secret);
    changedCore = true;
  }

  // 2. ADMIN_EMAILS — from `--admin <emails>`, NodeWarden, or a prompt when it's nowhere yet.
  const adminFlag = flagValue("--admin")?.trim();
  const adminArg = adminFlag ? parseAdminEmails(adminFlag) : undefined;
  if (adminFlag && !adminArg) {
    say(`warn --admin "${adminFlag}" is not a comma-separated list of emails; ignored`);
  }
  const hasAdminOnWorker = /\bADMIN_EMAILS\b/.test(onWorker);
  const fromVault = process.env.ADMIN_EMAILS?.trim();
  const prompted = !adminArg && !fromVault && !hasAdminOnWorker ? promptAdminEmails() : undefined;
  const newAdmins = adminArg ?? prompted;
  const adminVal = newAdmins || fromVault;
  if (adminVal) {
    if (newAdmins) {
      await vaultSet("ADMIN_EMAILS", newAdmins);
      say(`ok   stored ADMIN_EMAILS in NodeWarden (${REMY_ID_VAULT_FOLDER})`);
      process.env.ADMIN_EMAILS = newAdmins;
    }
    if (!hasAdminOnWorker || newAdmins || forceSync) {
      putSecret("ADMIN_EMAILS", adminVal);
      changedCore = true;
    } else {
      say("ok   ADMIN_EMAILS already on the Worker");
    }
  } else if (!hasAdminOnWorker) {
    say("skip ADMIN_EMAILS not set yet (run: bun run setup secrets -- --admin you@example.com)");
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

  if (changedCore && isProductionTarget()) {
    await verifyLive();
  }
}

await main();
