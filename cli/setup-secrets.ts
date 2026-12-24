// `bun run setup secrets` (= `bun run setup:secrets`): idempotent setup for remy-id's core secrets,
// on the target the runner picked (`-- --target staging`; cli/target.ts). Generates
// BETTER_AUTH_SECRET automatically if missing, stores it in the target's NodeWarden folder, and
// pipes it straight into `void secret put` on stdin — never printed. ADMIN_EMAILS comes from
// `--admin a@x,b@y`, NodeWarden, or (in a terminal) a prompt. Values the target's fnox profile sets
// itself (staging's TEST_SIGN_IN=on) go onto the Worker with them (PROFILE_WORKER_VALUES).
//   -- --sync                         re-push NodeWarden's values to the Worker (same values: sessions survive)
//   -- --remove [--yes] [--keep-vault] tear core secrets down (cli/core-secrets.ts)
//   -- --expire-keys [--local] [--yes] expire every signing key, no secret changes (cli/core-secrets.ts)
// A NEW BETTER_AUTH_SECRET (none in NodeWarden, e.g. after a full `-- --remove`) first expires every
// signing key in the target's D1, because their private keys are encrypted with the old secret
// (NEW_SECRET_EFFECTS in cli/core-secrets-plan.ts lists what changes and what doesn't).
// After changing the target's Worker it waits until the live Worker answers again and the signed
// CLI door accepts the secret.
import {
  adminRpc,
  cliSite,
  cliVault,
  isDeployedTarget,
  putSecret,
  remyIdOrigin,
  say,
  stop,
  targetCmd,
  vaultSet,
  SHOW_SECRET_FLAG,
  handOverAuthSecret,
} from "./_lib";
import {
  EXPIRE_KEYS_COMMAND,
  NEW_SECRET_EFFECTS,
  expireKeysCommand,
  expireLocalKeys,
  expireTargetKeys,
  profileWorkerValues,
  randomSecret,
  removeCoreSecrets,
  promptAdminEmails,
  sayBullet,
  waitForHealth,
} from "./core-secrets";
import { authSecretStep, parseAdminEmails } from "./core-secrets-plan";
import { requireWorkerSecretNames } from "./worker-state";

function flagValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

/** Live proof after a change: the Worker serves again and accepts this CLI's signed requests. */
async function verifyLive() {
  const up = await waitForHealth((status) => status === 200, 20);
  if (!up.ok) {
    say(
      `warn live /health answers HTTP ${up.status ?? "?"}; check again with: ${targetCmd("bun run doctor")}`,
    );
    return;
  }
  // A replaced secret reaches every Worker instance within seconds: retry until one signed with it
  // is accepted (the Worker may still answer /health with the old one).
  let lastError = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const status = await adminRpc().setup.status({});
      const row = status.readiness.find((r) => r.id === "core-secrets");
      say(
        `ok   live: Worker answers again, signed CLI accepted · ${row?.label ?? "Core secrets"} — ${row?.status ?? "?"}${row ? ` (${row.detail})` : ""}`,
      );
      return;
    } catch (error) {
      lastError = String(error);
      await Bun.sleep(3000);
    }
  }
  say(
    `warn live Worker answers, but the signed CLI request failed (${lastError}); check: ${targetCmd("bun run doctor")}`,
  );
}

async function main() {
  if (process.argv.includes("--remove")) {
    await removeCoreSecrets({
      yes: process.argv.includes("--yes"),
      keepVault: process.argv.includes("--keep-vault"),
    });
    return;
  }
  if (process.argv.includes("--expire-keys")) {
    await expireKeysCommand({
      local: process.argv.includes("--local"),
      yes: process.argv.includes("--yes"),
    });
    return;
  }
  const forceSync = process.argv.includes("--sync");
  // Stops on a target without a deployed Worker (`bun run setup` deploys first).
  const onWorker = await requireWorkerSecretNames();
  let changedCore = false;

  // 1. BETTER_AUTH_SECRET — generate once, keep in NodeWarden, pipe straight to Cloudflare.
  const existingAuth = process.env.BETTER_AUTH_SECRET?.trim() ?? "";
  const authStep = authSecretStep({
    inVault: Boolean(existingAuth),
    onWorker: /\bBETTER_AUTH_SECRET\b/.test(onWorker),
    forceSync,
  });
  if (authStep.kind === "keep") {
    say(`ok   BETTER_AUTH_SECRET already in ${cliVault().place} and on the Worker`);
  } else if (authStep.kind === "sync") {
    await putSecret("BETTER_AUTH_SECRET", existingAuth);
    changedCore = true;
  } else {
    if (!isDeployedTarget()) {
      stop(
        `A new BETTER_AUTH_SECRET goes to the ${cliSite().target.name} Worker and its D1, but REMY_ID_URL points at ${remyIdOrigin()}. Unset REMY_ID_URL.`,
      );
    }
    say("...  making a NEW BETTER_AUTH_SECRET:");
    for (const effect of NEW_SECRET_EFFECTS) {
      sayBullet(effect, "     ");
    }
    // Before the secret exists anywhere: stops with nothing changed when D1 can't be reached.
    await expireTargetKeys();
    const secret = randomSecret();
    await vaultSet("BETTER_AUTH_SECRET", secret);
    say(`ok   generated and stored BETTER_AUTH_SECRET in ${cliVault().place}`);
    handOverAuthSecret(secret, process.argv.includes(SHOW_SECRET_FLAG));
    // The signed CLI door (verifyLive) must sign with the new secret.
    process.env.BETTER_AUTH_SECRET = secret;
    await putSecret("BETTER_AUTH_SECRET", secret);
    changedCore = true;
    // `bun run dev` signs with NodeWarden's secret through fnox, so local keys are dead too.
    await expireLocalKeys();
    say(
      `     Other checkouts that run bun run dev: run ${targetCmd(`${EXPIRE_KEYS_COMMAND} --local`)} there.`,
    );
  }

  // 2. ADMIN_EMAILS — from `--admin <emails>`, NodeWarden, or a prompt when it's nowhere yet.
  const adminFlag = flagValue("--admin")?.trim();
  const adminArg = adminFlag ? parseAdminEmails(adminFlag) : undefined;
  if (adminFlag && !adminArg) {
    say(`warn --admin "${adminFlag}" is not a comma-separated list of emails; ignored`);
  }
  const hasAdminOnWorker = /\bADMIN_EMAILS\b/.test(onWorker);
  const fromVault = process.env.ADMIN_EMAILS?.trim();
  const prompted =
    !adminArg && !fromVault && !hasAdminOnWorker ? await promptAdminEmails() : undefined;
  const newAdmins = adminArg ?? prompted;
  const adminVal = newAdmins || fromVault;
  if (adminVal) {
    if (newAdmins) {
      await vaultSet("ADMIN_EMAILS", newAdmins);
      say(`ok   stored ADMIN_EMAILS in ${cliVault().place}`);
      process.env.ADMIN_EMAILS = newAdmins;
    }
    if (!hasAdminOnWorker || newAdmins || forceSync) {
      await putSecret("ADMIN_EMAILS", adminVal);
      changedCore = true;
    } else {
      say("ok   ADMIN_EMAILS already on the Worker");
    }
  } else if (!hasAdminOnWorker) {
    say(
      `skip ADMIN_EMAILS not set yet (run: ${targetCmd("bun run setup secrets -- --admin you@example.com")})`,
    );
  } else {
    say("ok   ADMIN_EMAILS already on the Worker");
  }

  // 3. Values the target's fnox profile sets (staging: TEST_SIGN_IN=on), not NodeWarden's.
  for (const name of profileWorkerValues()) {
    const value = process.env[name]?.trim() ?? "";
    if (!new RegExp(`\\b${name}\\b`).test(onWorker) || forceSync) {
      await putSecret(name, value);
    } else {
      say(`ok   ${name} already on the Worker (from the fnox profile)`);
    }
  }

  // 4. Optional Turnstile keys — from flags or existing NodeWarden values.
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
        say(`ok   stored ${name} in ${cliVault().place}`);
      }
      if (!hasOnWorker || argVal || forceSync) {
        await putSecret(name, val);
      } else {
        say(`ok   ${name} already on the Worker`);
      }
    } else if (!hasOnWorker) {
      say(`skip ${name} not set (optional; pass ${flag} <value> to enable Turnstile)`);
    } else {
      say(`ok   ${name} already on the Worker`);
    }
  }

  if (changedCore && isDeployedTarget()) {
    await verifyLive();
  }
  if (authStep.kind === "new" && authStep.replacesLive) {
    // The old secret kept serving while the new one rolled out: expire keys it made meanwhile.
    await expireTargetKeys({ again: true });
  }
}

await main();
