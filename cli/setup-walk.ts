// `bun run setup -- --target <name>` (`remy-id setup --target <name>`): takes the target from
// nothing to fully set up, in the order of cli/environment-plan.ts, and pauses only where a person
// must act (unlocking the vault, typing the staff list, Email Sending's DNS changes, the Google and
// Apple consoles). It starts only on a named target (cli/setup.ts). Each step looks first and skips
// what is already done, so it can be run any time:
//
//    1 store         the secrets store answers with a Cloudflare token (cli/secret-store.ts: the
//                    env store, NodeWarden through fnox, or Sigillo), then the preflight: the token
//                    reaches every API the walk uses, the zone is active, Email Sending is
//                    available (cli/preflight.ts; `--skip-preflight` skips it)
//    2 core secrets  in the store: BETTER_AUTH_SECRET (made for a brand-new environment; with the
//                    env store the one value the person keeps, handOverAuthSecret) and
//                    ADMIN_EMAILS (asked, or `--admin a@x,b@y`)
//    3 email         the sending subdomain ready (`void email status`; else `void email setup`,
//                    which asks before it changes DNS; outside a checkout or with `--onboard-email`,
//                    Cloudflare's API, asked in a terminal unless `--onboard-email` answered it)
//    4 deploy        the first deploy (cli/deploy.ts: ids by name, the gate, `void deploy`; outside
//                    a checkout or under `remy-id self-host`, the release bundle through
//                    Cloudflare's API, cli/bundle-deploy.ts)
//    5 core secrets  onto the Worker right after it (`bun run setup secrets`): Void's first deploy
//                    makes a random BETTER_AUTH_SECRET, NodeWarden's replaces it (a release
//                    bundle's first upload carries the store's already)
//    6 Turnstile     its own widget, automatic
//    7 Google        optional (the console steps are walked)
//    8 Apple         optional (needs the organisation's Apple Developer account)
//    9 MCP           the staff-only connector client
//   10 cli           the command-line client `bun run admin login` signs staff in with
//   11 Access        optional: Cloudflare Access in front of Admin (`bun run setup access`; needs
//                    Zero Trust on the account, plans/admin-access.md)
//   12 docs-try      the public client the docs' try-it page signs in with (no secret)
//   13 alerts        optional: the alert webhook (`bun run setup alerts`; its URL asked, or
//                    `--webhook <url>`)
//   14 smoke         the live target answers as it should
//
// The optional steps are asked, unless `--with` / `--without` answered them (cli/setup-walk-plan.ts);
// with no terminal an unanswered question stops the walk at once, naming the flag. `--until <step>`
// stops after that step (WALK_STEP_IDS), e.g. to deploy and put the secrets before the domain
// answers.
//
// Every step has an equally complete remove; `bun run setup -- --remove-all` runs them all,
// newest first (cli/remove-all.ts). Each step that is its own script runs as its own process
// (scriptCommand: `bun cli/<script>.ts`, or the remy-id binary itself).
import { parseAdminEmails } from "./core-secrets-plan";
import { promptAdminEmails, randomSecret } from "./core-secrets";
import {
  cliTarget,
  cliVault,
  readLine,
  repoRoot,
  requireCheckout,
  say,
  stop,
  targetCmd,
  vaultDiagnosis,
  SHOW_SECRET_FLAG,
  handOverAuthSecret,
  vaultSet,
  voidRun,
  walkCmd,
} from "./_lib";
import { cloudflareApi } from "./cloudflare-api";
import type { CfApi } from "./cloudflare-api";
import { emailSendingState, onboardEmailSending } from "./cloudflare-deploy";
import { runDeploy } from "./deploy";
import { findDatabases, findEmailDns, findWorker } from "./environment";
import { printPreflight, runPreflight } from "./preflight";
import { BUNDLE_ENV, scriptCommand, viaCloudflareApi } from "./runtime";
import type { CliScript } from "./runtime";
import { OPTIONAL_QUESTION, choiceFlags, parseWalkChoices } from "./setup-walk-plan";
import { CF_LOGIN_ENV } from "./target-args";
import type { OptionalStep, WalkChoices } from "./setup-walk-plan";

export interface WalkFlags {
  /** `--admin a@x,b@y`: the staff list, without a prompt. */
  admin?: string;
  /** What `--with` / `--without` answered for the optional steps (cli/setup-walk-plan.ts). */
  choices?: WalkChoices;
  /** `--delete-empty-worker`: the first deploy deletes a Worker a failed deploy left empty. */
  deleteEmptyWorker?: boolean;
  /** `--show-secret`: a BETTER_AUTH_SECRET the walk makes is shown once, in a terminal. */
  showSecret?: boolean;
  /** `--until <step>`: stop after this step (one of WALK_STEP_IDS). */
  until?: WalkStepId;
  /** `--onboard-email`: onboard the address for Email Sending without asking (it changes DNS). */
  onboardEmail?: boolean;
  /** `--from <version>`: the release an unrecorded database runs (a release bundle's deploy). */
  from?: string | null;
  /** `--skip-preflight`: don't check the Cloudflare token's permissions first (cli/preflight.ts). */
  skipPreflight?: boolean;
  /** `--webhook <url>`: the alert webhook's URL, handed to `bun run setup alerts`. */
  webhook?: string;
}

/** The walk's steps, by the names `--until` takes. */
export const WALK_STEP_IDS = [
  "store",
  "vault-secrets",
  "email",
  "deploy",
  "worker-secrets",
  "turnstile",
  "google",
  "apple",
  "mcp",
  "cli",
  "access",
  "docs-try",
  "alerts",
  "smoke",
] as const;
export type WalkStepId = (typeof WALK_STEP_IDS)[number];

export function isWalkStepId(value: string): value is WalkStepId {
  return (WALK_STEP_IDS as ReadonlyArray<string>).includes(value);
}

function flagValue(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** The walk's flags, from `bun run setup -- --target <name> …` (and `remy-id self-host …`). */
export function walkFlags(args: ReadonlyArray<string>): WalkFlags {
  const choices = parseWalkChoices(flagValue(args, "--with"), flagValue(args, "--without"));
  if ("error" in choices) {
    stop(choices.error);
  }
  const webhook = flagValue(args, "--webhook");
  const until = flagValue(args, "--until");
  if (until !== undefined && !isWalkStepId(until)) {
    stop(`--until takes one of the walk's steps: ${WALK_STEP_IDS.join(", ")}.`);
  }
  return {
    admin: flagValue(args, "--admin"),
    choices,
    deleteEmptyWorker: args.includes("--delete-empty-worker"),
    showSecret: args.includes("--show-secret"),
    onboardEmail: args.includes("--onboard-email"),
    from: flagValue(args, "--from") ?? null,
    skipPreflight: args.includes("--skip-preflight"),
    ...(webhook ? { webhook } : null),
    ...(until ? { until } : null),
  };
}

/** One of the CLI's own scripts, as its own process with the terminal attached; its exit code. */
function runStep(script: CliScript, args: ReadonlyArray<string> = []): number {
  return spawn(scriptCommand(script, args));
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
  say(`\n── ${step}/14 ${title} ──`);
}

function pause(message: string, rerun = walkCmd()): never {
  say(`\n!!   ${message}`);
  stop(`Then run it again: ${rerun} (done steps are skipped).`);
}

/**
 * An optional step's answer: the flags' (`--with` / `--without`), else y/N in a terminal. With no
 * terminal and no flag the walk stops at once, naming the flags (readLine).
 */
async function chosen(step: OptionalStep, choices: WalkChoices | undefined): Promise<boolean> {
  const answered = choices?.[step];
  if (answered !== undefined) {
    return answered;
  }
  const answer = await readLine(
    `     ${OPTIONAL_QUESTION[step]} [y/N]: `,
    false,
    choiceFlags(step),
  );
  return answer.trim().toLowerCase() === "y";
}

function emailReady(): boolean {
  return voidRun(["email", "status", "--platform", "cloudflare"], {
    what: "Checking the email sending subdomain (`void email status`)",
  }).ok;
}

/**
 * Step 3 outside a checkout: Cloudflare's API, as `void email setup` does for a sending-only
 * address. Onboarding changes DNS (SPF, DKIM, DMARC, a bounce MX under the address), so a person
 * says yes first, or `--onboard-email` did.
 */
async function ensureEmailSendingViaApi(api: CfApi, onboard: boolean | undefined): Promise<void> {
  const target = cliTarget();
  let state = await emailSendingState(api, target.zone, target.host);
  if (state.kind === "unknown") {
    pause(`Cloudflare doesn't answer about Email Sending on ${target.host}: ${state.reason}.`);
  }
  if (state.kind === "ready") {
    say(`ok   ${target.host} is ready for Email Sending`);
    return;
  }
  if (state.kind === "absent") {
    const left = await findEmailDns(api, state.zoneId, target);
    if (left.items.length > 0) {
      pause(
        `${target.host} has email DNS records left from an earlier setup (${left.items.map((r) => r.name).join(", ")}): Cloudflare won't onboard it again until they are gone. Delete them in the zone ${target.zone}, or run ${targetCmd("bun run setup email -- --remove")}.`,
      );
    }
    say(
      `     ${target.host} is not onboarded for Email Sending. Onboarding adds DNS records under it in ${target.zone}: SPF, DKIM, DMARC and a bounce MX.`,
    );
    const yes =
      onboard === true ||
      (await readLine(`     Onboard ${target.host} now? [y/N]: `, false, "--onboard-email"))
        .trim()
        .toLowerCase() === "y";
    if (!yes) {
      pause(
        `Email Sending is needed for sign-in codes. Onboard ${target.host}, then run it again.`,
      );
    }
    await onboardEmailSending(api, state.zoneId, target.host);
    say(`ok   onboarded ${target.host} for Email Sending`);
    state = await emailSendingState(api, target.zone, target.host);
  }
  for (let attempt = 1; state.kind !== "ready" && attempt <= 10; attempt++) {
    say(`...  waiting for Cloudflare to verify the DNS records (${attempt}/10, 30s)`);
    await Bun.sleep(30_000);
    state = await emailSendingState(api, target.zone, target.host);
  }
  if (state.kind !== "ready") {
    pause(`${target.host} is not verified yet (DNS can take a while). Run it again later.`);
  }
  say("ok   ready");
}

/**
 * Step 3 (also `bun run setup email`): the target's address ready for Cloudflare Email Sending,
 * handing over to `void email setup` in a terminal and waiting for Cloudflare to verify it.
 * Outside a checkout, or with `--onboard-email` (`onboard`), through Cloudflare's API instead.
 */
export async function ensureEmailSending(onboard?: boolean): Promise<void> {
  const target = cliTarget();
  // `--onboard-email` answered the question up front: Cloudflare's API needs no terminal, where
  // `void email setup` asks in one.
  if (viaCloudflareApi() || onboard === true) {
    const api = cloudflareApi();
    if (!api) {
      pause("CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set.");
    }
    await ensureEmailSendingViaApi(api, onboard);
    return;
  }
  if (emailReady()) {
    say("ok   ready (void email status)");
  } else if (!process.stdin.isTTY) {
    pause(
      `${target.host} is not ready for Email Sending. In a terminal run ${targetCmd("bun run email:setup")} (it asks before it changes DNS), then wait until ${targetCmd("bun run email:status")} says ready.`,
    );
  } else {
    say("     Not ready: handing over to `void email setup` (it asks before it changes DNS).");
    if (runStep("email-setup") !== 0) {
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

/**
 * The walk's preflight (also `remy-id self-host`'s first step): the token reaches every API the
 * walk uses, else the walk stops before it changes anything, naming what is missing. Access's
 * permissions only when `--with access` chose it (otherwise its own step checks them).
 */
export async function preflightStep(flags: WalkFlags, rerun = walkCmd()): Promise<void> {
  if (flags.skipPreflight) {
    say(
      `--   preflight skipped (--skip-preflight); check the token any time with ${targetCmd("bun run preflight")}`,
    );
    return;
  }
  const access = flags.choices?.access === true;
  const report = await runPreflight({ access });
  if ("error" in report) {
    pause(report.error, rerun);
  }
  if (!report.ready) {
    say("!!   preflight: the Cloudflare token is not ready for the walk");
    printPreflight(report, access, false);
    pause(
      "The walk stopped before changing anything. Fix the token, or skip this check with --skip-preflight.",
      rerun,
    );
  }
  say(
    `ok   preflight: the token reaches everything the walk uses${access ? "" : " (Access is checked if you choose it)"}`,
  );
}

/** The walk; stops (with what to do) where a person must act, returns when the target is set up. */
export async function runWalk(flags: WalkFlags = {}): Promise<void> {
  const target = cliTarget();
  // From a checkout, steps 3 to 5 run Void from source: say so before anything. Outside one (or
  // under `remy-id self-host`) they go through Cloudflare's API with the release bundle.
  const viaApi = viaCloudflareApi();
  if (!viaApi) {
    requireCheckout("The walk (its email, deploy and secrets steps run Void from source)");
  }
  say(`\n=== Remy ID from nothing: ${target.name} (https://${target.host}) ===`);
  const stopsAfter = (step: WalkStepId): boolean => {
    if (flags.until !== step) {
      return false;
    }
    say(
      `\nok   stopped after the ${step} step (--until ${step}). Run it again without --until to go on.`,
    );
    return true;
  };

  heading(1, "secrets store and preflight");
  const api = cloudflareApi();
  if (!api) {
    const kind = cliVault().kind;
    pause(
      kind === "sigillo"
        ? "No Cloudflare token came from Sigillo's shared project."
        : kind === "env"
          ? `CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set: export them, or put them in ${cliVault().place}.`
          : `No Cloudflare token came through fnox: NodeWarden is locked or unreachable. ${await vaultDiagnosis()}`,
    );
  }
  say(
    cliVault().kind === "env"
      ? `ok   ${cliVault().place}, with a Cloudflare token${process.env[CF_LOGIN_ENV] ? ` (your ${process.env[CF_LOGIN_ENV]} login's)` : ""}`
      : `ok   ${cliVault().place} answers, with the shared Cloudflare token`,
  );
  await preflightStep(flags);

  if (stopsAfter("store")) {
    return;
  }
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
    const secret = randomSecret();
    await vaultSet("BETTER_AUTH_SECRET", secret);
    say(`ok   made a new BETTER_AUTH_SECRET and stored it in ${cliVault().place}`);
    handOverAuthSecret(secret, flags.showSecret === true);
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
    const admins = fromFlag ?? (await promptAdminEmails());
    if (!admins) {
      pause(
        `ADMIN_EMAILS (the staff list) is not in ${cliVault().name}, and there is no terminal to ask in.`,
        `${walkCmd()} --admin you@example.com`,
      );
    }
    await vaultSet("ADMIN_EMAILS", admins);
    say(`ok   stored ADMIN_EMAILS in ${cliVault().place}`);
  }

  if (stopsAfter("vault-secrets")) {
    return;
  }

  heading(3, `email sending subdomain ${target.host}`);
  await ensureEmailSending(flags.onboardEmail);
  if (stopsAfter("email")) {
    return;
  }

  heading(4, "first deploy");
  let justDeployed = false;
  // Under `remy-id self-host` a deployed Worker is updated to the bundle's release (only pending
  // migrations, its secrets kept); otherwise `bun run deploy` ships changes.
  const updating = worker.kind === "deployed" && Boolean(process.env[BUNDLE_ENV]?.trim());
  if (worker.kind === "deployed" && !updating) {
    say(`ok   Worker ${target.worker} is deployed (${targetCmd("bun run deploy")} ships changes)`);
  } else if (updating) {
    if (!(await runDeploy({ gate: false, smoke: false, from: flags.from ?? null }))) {
      pause(`The update of ${target.name} did not finish: see above.`);
    }
  } else {
    if (
      !(await runDeploy({
        gate: true,
        smoke: false,
        deleteEmptyWorker: flags.deleteEmptyWorker === true,
        from: flags.from ?? null,
      }))
    ) {
      pause(`The first deploy of ${target.name} did not finish: see above.`);
    }
    justDeployed = true;
  }
  if (stopsAfter("deploy")) {
    return;
  }

  heading(5, "core secrets onto the Worker");
  // Right after Void's first deploy the Worker holds Void's random BETTER_AUTH_SECRET: NodeWarden's
  // replaces it (--sync), then the signing keys made meanwhile with Void's are expired. A release
  // bundle's first upload carried the store's own, so there is nothing to replace.
  const replacesVoids = justDeployed && !viaApi;
  const secretsArgs = replacesVoids ? ["--sync"] : [];
  if (
    runStep("setup-secrets", [
      ...secretsArgs,
      ...(flags.admin ? ["--admin", flags.admin] : []),
      ...(flags.showSecret ? [SHOW_SECRET_FLAG] : []),
    ]) !== 0
  ) {
    pause("Core secrets are not on the Worker yet: see above.");
  }
  if (replacesVoids && runStep("setup-secrets", ["--expire-keys", "--yes"]) !== 0) {
    say("warn could not expire the signing keys made before the sync: see above");
  }
  if (stopsAfter("worker-secrets")) {
    return;
  }

  heading(6, "Turnstile");
  if (runStep("setup-turnstile") !== 0) {
    pause("Turnstile is not set up yet: see above.");
  }
  if (stopsAfter("turnstile")) {
    return;
  }

  heading(7, "Google (optional)");
  if (await chosen("google", flags.choices)) {
    if (runStep("setup-google") !== 0) {
      pause("Google is not set up yet: see above.", targetCmd("bun run setup google"));
    }
  } else {
    say(`--   skipped: later, ${targetCmd("bun run setup google")}`);
  }
  if (stopsAfter("google")) {
    return;
  }

  heading(8, "Apple (optional)");
  if (await chosen("apple", flags.choices)) {
    if (runStep("setup-apple") !== 0) {
      pause("Apple is not set up yet: see above.", targetCmd("bun run setup apple"));
    }
  } else {
    say(
      `--   skipped: later, ${targetCmd("bun run setup apple")} (needs the organisation's Apple Developer account)`,
    );
  }
  if (stopsAfter("apple")) {
    return;
  }

  heading(9, "MCP connector");
  if (runStep("setup", ["mcp"]) !== 0) {
    pause("The MCP client is not registered yet: see above.", targetCmd("bun run setup mcp"));
  }
  if (stopsAfter("mcp")) {
    return;
  }

  heading(10, "command-line sign-in");
  // The client `bun run admin login` signs staff in with; until it exists the walk's own steps are
  // signed with BETTER_AUTH_SECRET (cli/_lib.ts adminRpc).
  if (runStep("setup", ["cli"]) !== 0) {
    pause(
      "The command-line client is not registered yet: see above.",
      targetCmd("bun run setup cli"),
    );
  }
  if (stopsAfter("cli")) {
    return;
  }

  heading(11, "Cloudflare Access (optional)");
  if (await chosen("access", flags.choices)) {
    if (runStep("setup-access") !== 0) {
      pause("Cloudflare Access is not set up yet: see above.", targetCmd("bun run setup access"));
    }
  } else {
    say(
      `--   skipped: later, ${targetCmd("bun run setup access")} (needs Zero Trust on the Cloudflare account)`,
    );
  }
  if (stopsAfter("access")) {
    return;
  }

  heading(12, "Try-it page in the docs");
  if (runStep("setup", ["docs-try"]) !== 0) {
    pause(
      "The client /docs/try signs in with is not registered yet: see above.",
      targetCmd("bun run setup docs-try"),
    );
  }
  if (stopsAfter("docs-try")) {
    return;
  }

  heading(13, "alert webhook (optional)");
  if (await chosen("alerts", flags.choices)) {
    const args = flags.webhook ? ["--webhook", flags.webhook] : [];
    if (runStep("setup-alerts", args) !== 0) {
      pause(
        "The alert webhook is not set up yet: see above.",
        targetCmd("bun run setup alerts -- --webhook <url>"),
      );
    }
  } else {
    say(
      `--   skipped: health alerts go by email to staff. Later: ${targetCmd("bun run setup alerts -- --webhook <url>")}`,
    );
  }
  if (stopsAfter("alerts")) {
    return;
  }

  heading(14, "smoke");
  if (runStep("check-live") !== 0) {
    pause(`Smoke failed on ${target.name}: see above.`, targetCmd("bun run smoke"));
  }
  say(
    `\nok   ${target.name} is set up from nothing. Apps: ${targetCmd("bun run setup app add <appId> --name <name>")}. Status any time: ${targetCmd("bun run doctor")}.`,
  );
}
