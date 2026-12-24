// `bun run setup` (production) or `bun run setup -- --target <name>`: takes the target from nothing
// to fully set up, in the order of cli/environment-plan.ts, and pauses only where a person must act
// (unlocking the vault, typing the staff list, Email Sending's DNS changes, the Google and Apple
// consoles). Each step looks first and skips what is already done, so it can be run any time:
//
//    1 vault         NodeWarden answers (the Shared Cloudflare token came through fnox)
//    2 core secrets  in NodeWarden: BETTER_AUTH_SECRET (made for a brand-new environment) and
//                    ADMIN_EMAILS (asked, or `--admin a@x,b@y`)
//    3 email         the sending subdomain ready (`void email status`; else `void email setup`,
//                    which asks before it changes DNS)
//    4 deploy        the first deploy (cli/deploy.ts: ids by name, the gate, `void deploy`)
//    5 core secrets  onto the Worker right after it (`bun run setup secrets`): Void's first deploy
//                    makes a random BETTER_AUTH_SECRET, NodeWarden's replaces it
//    6 Turnstile     its own widget, automatic
//    7 Google        asked (the console steps are walked)
//    8 Apple         asked (needs the organisation's Apple Developer account)
//    9 MCP           the staff-only connector client
//   10 Access        asked: Cloudflare Access in front of Admin (`bun run setup access`; needs Zero
//                    Trust on the account, plans/admin-access.md)
//   11 smoke         the live target answers as it should
//
// Every step has an equally complete remove; `bun run setup -- --remove-all` runs them all,
// newest first (cli/remove-all.ts).
import { parseAdminEmails } from "./core-secrets-plan";
import { promptAdminEmails, randomSecret } from "./core-secrets";
import {
  cliTarget,
  cliVault,
  readLine,
  repoRoot,
  say,
  stop,
  targetCmd,
  vaultDiagnosis,
  vaultSet,
} from "./_lib";
import { cloudflareApi } from "./cloudflare-api";
import { runDeploy } from "./deploy";
import { findDatabases, findWorker } from "./environment";

export interface WalkFlags {
  /** `--admin a@x,b@y`: the staff list, without a prompt. */
  admin?: string;
  /**
   * `--with google,apple,access`: set these optional items up without asking (`--with none` skips
   * them all).
   */
  with?: ReadonlyArray<string>;
}

function spawn(cmd: Array<string>): number {
  const done = Bun.spawnSync(cmd, {
    cwd: repoRoot,
    env: process.env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return done.exitCode ?? 1;
}

function heading(step: number, title: string) {
  say(`\n── ${step}/11 ${title} ──`);
}

function pause(message: string, rerun = targetCmd("bun run setup")): never {
  say(`\n!!   ${message}`);
  stop(`Then run it again: ${rerun} (done steps are skipped).`);
}

/** Asks y/N in a terminal; false without one. */
function yes(question: string): boolean {
  return process.stdin.isTTY
    ? readLine(`     ${question} [y/N]: `).trim().toLowerCase() === "y"
    : false;
}

function emailReady(): boolean {
  return (
    Bun.spawnSync(["bunx", "void", "email", "status", "--platform", "cloudflare"], {
      cwd: repoRoot,
      env: process.env,
      stdout: "ignore",
      stderr: "ignore",
    }).exitCode === 0
  );
}

/**
 * Step 3 (also `bun run setup email`): the target's address ready for Cloudflare Email Sending,
 * handing over to `void email setup` in a terminal and waiting for Cloudflare to verify it.
 */
export async function ensureEmailSending(): Promise<void> {
  const target = cliTarget();
  if (emailReady()) {
    say("ok   ready (void email status)");
  } else if (!process.stdin.isTTY) {
    pause(
      `${target.host} is not ready for Email Sending. In a terminal run ${targetCmd("bun run email:setup")} (it asks before it changes DNS), then wait until ${targetCmd("bun run email:status")} says ready.`,
    );
  } else {
    say("     Not ready: handing over to `void email setup` (it asks before it changes DNS).");
    if (spawn(["bun", "cli/email-setup.ts"]) !== 0) {
      pause(
        `\`void email setup\` stopped. Fix what it said, or run ${targetCmd("bun run email:setup")}.`,
      );
    }
    let ready = emailReady();
    for (let attempt = 1; !ready && attempt <= 10; attempt++) {
      say(`...  waiting for Cloudflare to verify the DNS records (${attempt}/10, 30s)`);
      await Bun.sleep(30_000);
      ready = emailReady();
    }
    if (!ready) {
      pause(
        `${target.host} is not verified yet (DNS can take a while). Wait until ${targetCmd("bun run email:status")} says ready.`,
      );
    }
    say("ok   ready");
  }
}

/** The walk; stops (with what to do) where a person must act, returns when the target is set up. */
export async function runWalk(flags: WalkFlags = {}): Promise<void> {
  const target = cliTarget();
  say(`\n=== Remy ID from nothing: ${target.name} (https://${target.host}) ===`);

  heading(1, "vault");
  const api = cloudflareApi();
  if (!api) {
    pause(
      cliVault().kind === "sigillo"
        ? "No Cloudflare token came from Sigillo's shared project."
        : `No Cloudflare token came through fnox: NodeWarden is locked or unreachable. ${await vaultDiagnosis()}`,
    );
  }
  say(`ok   ${cliVault().place} answers, with the shared Cloudflare token`);

  const worker = await findWorker(api, target);
  if (worker.kind === "unknown") {
    pause(`Cloudflare doesn't answer about the Worker ${target.worker}: ${worker.reason}`);
  }
  const fresh = worker.kind !== "deployed";

  heading(2, `core secrets in ${cliVault().name}`);
  if (process.env.BETTER_AUTH_SECRET?.trim()) {
    say(`ok   BETTER_AUTH_SECRET is in ${cliVault().name}`);
  } else if (fresh && (await findDatabases(api, target)).items.length === 0) {
    // Brand new: no Worker and no database, so no signing key a new secret could orphan.
    await vaultSet("BETTER_AUTH_SECRET", randomSecret());
    say(`ok   made a new BETTER_AUTH_SECRET and stored it in ${cliVault().place}`);
  } else {
    say(
      `--   none in ${cliVault().name}: step 5 makes one and expires the signing keys it would orphan`,
    );
  }
  if (process.env.ADMIN_EMAILS?.trim()) {
    say(`ok   ADMIN_EMAILS is in ${cliVault().name}`);
  } else {
    const fromFlag = flags.admin ? parseAdminEmails(flags.admin) : null;
    if (flags.admin && !fromFlag) {
      stop(`--admin "${flags.admin}" is not a comma-separated list of emails.`);
    }
    const admins = fromFlag ?? promptAdminEmails();
    if (!admins) {
      pause(
        `ADMIN_EMAILS (the staff list) is not in ${cliVault().name}, and there is no terminal to ask in.`,
        targetCmd("bun run setup -- --admin you@example.com"),
      );
    }
    await vaultSet("ADMIN_EMAILS", admins);
    say(`ok   stored ADMIN_EMAILS in ${cliVault().place}`);
  }

  heading(3, `email sending subdomain ${target.host}`);
  await ensureEmailSending();

  heading(4, "first deploy");
  let justDeployed = false;
  if (worker.kind === "deployed") {
    say(`ok   Worker ${target.worker} is deployed (${targetCmd("bun run deploy")} ships changes)`);
  } else {
    if (!(await runDeploy({ gate: true, smoke: false }))) {
      pause(`The first deploy of ${target.name} did not finish: see above.`);
    }
    justDeployed = true;
  }

  heading(5, "core secrets onto the Worker");
  // Right after a first deploy the Worker holds Void's random BETTER_AUTH_SECRET: NodeWarden's
  // replaces it (--sync), then the signing keys made meanwhile with Void's are expired.
  const secretsArgs = justDeployed ? ["--sync"] : [];
  if (
    spawn([
      "bun",
      "cli/setup-secrets.ts",
      ...secretsArgs,
      ...(flags.admin ? ["--admin", flags.admin] : []),
    ]) !== 0
  ) {
    pause("Core secrets are not on the Worker yet: see above.");
  }
  if (justDeployed && spawn(["bun", "cli/setup-secrets.ts", "--expire-keys", "--yes"]) !== 0) {
    say("warn could not expire the signing keys made before the sync: see above");
  }

  heading(6, "Turnstile");
  if (spawn(["bun", "cli/setup-turnstile.ts"]) !== 0) {
    pause("Turnstile is not set up yet: see above.");
  }

  const chosen = (provider: string) =>
    flags.with
      ? flags.with.includes(provider)
      : yes(`Set up Sign in with ${provider === "google" ? "Google" : "Apple"} now?`);

  heading(7, "Google (optional)");
  if (chosen("google")) {
    if (spawn(["bun", "cli/setup-google.ts"]) !== 0) {
      pause("Google is not set up yet: see above.", targetCmd("bun run setup google"));
    }
  } else {
    say(`--   skipped: later, ${targetCmd("bun run setup google")}`);
  }

  heading(8, "Apple (optional)");
  if (chosen("apple")) {
    if (spawn(["bun", "cli/setup-apple.ts"]) !== 0) {
      pause("Apple is not set up yet: see above.", targetCmd("bun run setup apple"));
    }
  } else {
    say(
      `--   skipped: later, ${targetCmd("bun run setup apple")} (needs the organisation's Apple Developer account)`,
    );
  }

  heading(9, "MCP connector");
  if (spawn(["bun", "cli/setup.ts", "mcp"]) !== 0) {
    pause("The MCP client is not registered yet: see above.", targetCmd("bun run setup mcp"));
  }

  heading(10, "Cloudflare Access (optional)");
  if (
    flags.with ? flags.with.includes("access") : yes("Put Cloudflare Access in front of Admin now?")
  ) {
    if (spawn(["bun", "cli/setup-access.ts"]) !== 0) {
      pause("Cloudflare Access is not set up yet: see above.", targetCmd("bun run setup access"));
    }
  } else {
    say(
      `--   skipped: later, ${targetCmd("bun run setup access")} (needs Zero Trust on the Cloudflare account)`,
    );
  }

  heading(11, "smoke");
  if (spawn(["bun", "cli/check-live.ts"]) !== 0) {
    pause(`Smoke failed on ${target.name}: see above.`, targetCmd("bun run smoke"));
  }
  say(
    `\nok   ${target.name} is set up from nothing. Apps: ${targetCmd("bun run setup app add <appId> --name <name>")}. Status any time: ${targetCmd("bun run doctor")}.`,
  );
}
