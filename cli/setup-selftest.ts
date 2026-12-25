// `bun run setup:selftest` (= `bun run setup selftest`): one-command proof that setup really
// round-trips. For each item: remove it → wait until the checklist (oRPC setup.status, the same
// rows as /admin/setup, the setup_status MCP tool and `bun run doctor`) reads missing → set it up
// again → wait until it reads ready. Prints one table row per item (or JSON with --json).
//
//   REMY_ID_URL=http://localhost:5174 bun run setup:selftest
//       local dev server: the server-side items (email-otp, mcp) through the signed oRPC client;
//       items kept in the target's Worker secrets and NodeWarden are skipped with the reason.
//   bun run setup:selftest -- --live [--yes] [--include-core-secrets] [--target staging]
//       the deployed target (production, or staging with --target staging), after a typed
//       confirmation of its host (--yes skips it): email-otp, mcp (a new client
//       secret goes to NodeWarden; connected MCP clients sign in again), and the gentle loop for
//       turnstile / google / apple (`-- --remove --yes --keep-provider --keep-vault`, then
//       `-- --sync`). Core secrets only with --include-core-secrets (the Worker refuses every
//       request for a few seconds). Never deletes anything at a provider.
//   --only <ids>  limit to some items (e.g. --only email-otp,turnstile)
// Locally (without --only) it also round-trips the "add app" item: `bun run prove:exchange` adds a
// throwaway app, signs a fake-Apple person in through the token-exchange grant (refusals included),
// deletes the person and removes the app (cli/prove-exchange.ts, fake providers on 127.0.0.1).
//   --json        progress on stderr, one JSON result on stdout
//
// Items that aren't ready beforehand are left alone (locally, server items are set up first). Before
// a gentle loop it checks that NodeWarden's copy is the live one, so --sync can't change anything.
// If a step fails, it puts that item back at once (restore / --sync) before going on, and exits 1.
// Never prints secret values. Rules: cli/setup-selftest-plan.ts.
//
//   bun run setup:selftest -- --from-nothing --target staging [--yes] [--admin <emails>]
//                           [--with <steps> | --without <steps>] [--delete-empty-worker]
//       the whole environment (never a protected one): remove-all, the nothing-left check, the
//       walk from nothing, smoke. Pauses only where a person must act; the walk's flags answer its
//       questions up front, and with no terminal an unanswered one stops the run at once.
//
// Each script it runs is its own process (scriptCommand: `bun cli/<script>.ts`, or the remy-id
// binary itself).
import { setupItem } from "../src/lib/setup-checklist";
import type { SetupItemId, SetupStatusWord } from "../src/lib/setup-checklist";
import {
  fetchLiveGoogleAuthorizeUrl,
  googleClientIdFromUrl,
  probeGoogleClientSecret,
} from "../src/lib/setup-providers";
import { providerRedirectUris } from "../src/lib/setup-spec";
import {
  adminRpc,
  cliSite,
  cliVault,
  humanOutputFd,
  humanOutputToStderr,
  isDeployedTarget,
  killTree,
  readLine,
  remyIdOrigin,
  repoRoot,
  say,
  stop,
  targetCmd,
  throwOnStop,
  walkCmd,
} from "./_lib";
import { waitForHealth } from "./core-secrets";
import { FNOX_TOML } from "./fnox-file";
import { scriptCommand } from "./runtime";
import type { CliScript } from "./runtime";
import { setupCli } from "./setup-cli";
import { restoreServerItem } from "./setup-email-otp";
import { removeItem, setupMcp } from "./setup-remove";
import {
  isSkip,
  parseSelftestArgs,
  planSelftest,
  targetError,
  fromNothingWalkArgs,
  walkArgsOf,
} from "./setup-selftest-plan";
import type { SelftestEntry, SelftestStep } from "./setup-selftest-plan";
import { TARGET_NAMED_ENV, fnoxProjectNames } from "./target-args";
import { cloudflareApi } from "./cloudflare-api";
import { liveTurnstileSiteKey, probeTurnstileSecret } from "./turnstile";
import { readTurnstileWidget } from "./turnstile-widget";

type SetupStatus = Awaited<ReturnType<ReturnType<typeof adminRpc>["setup"]["status"]>>;

export interface SelftestResult {
  id: SetupItemId;
  label: string;
  outcome: "passed" | "failed" | "skipped";
  removed: boolean;
  missingSeen: boolean;
  restored: boolean;
  okSeen: boolean;
  seconds: number | null;
  /** Skip reason, what failed, or "was missing: set up first". */
  note: string;
  /** Failed items only: ready again after the repair step. */
  recovered?: boolean;
  removeCommand?: string;
  restoreCommand?: string;
}

const POLL_MS = 2000;
/** Secret changes reach the live Worker within seconds; give it plenty. */
const WAIT_MS = 90_000;
/** A `--sync` script that hasn't finished by then is stuck (e.g. on a vault prompt). */
const SYNC_TIMEOUT_MS = 5 * 60_000;

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim().split("\n")[0] ?? "";
}

/** One item's status on the live checklist, or why it couldn't be read. */
async function rowStatus(id: SetupItemId): Promise<string> {
  try {
    const status = await adminRpc().setup.status({});
    return status.readiness.find((row) => row.id === id)?.status ?? "absent";
  } catch (error) {
    return `unreachable (${errorText(error)})`;
  }
}

async function waitForStatus(
  id: SetupItemId,
  want: SetupStatusWord,
): Promise<{ seen: boolean; last: string }> {
  const deadline = Date.now() + WAIT_MS;
  while (true) {
    const last = await rowStatus(id);
    if (last === want) {
      return { seen: true, last };
    }
    if (Date.now() > deadline) {
      return { seen: false, last };
    }
    await Bun.sleep(POLL_MS);
  }
}

/** Removed means "missing" on the checklist; without core secrets the Worker refuses everything. */
async function waitMissing(step: SelftestStep): Promise<{ seen: boolean; last: string }> {
  if (step.id === "core-secrets") {
    const down = await waitForHealth((s) => s !== null && s >= 500, WAIT_MS / 3000);
    return { seen: down.ok, last: `/health HTTP ${down.status ?? "unreachable"}` };
  }
  return waitForStatus(step.id, "missing");
}

async function waitReady(step: SelftestStep): Promise<{ seen: boolean; last: string }> {
  if (step.id === "core-secrets") {
    const up = await waitForHealth((s) => s === 200, WAIT_MS / 3000);
    if (!up.ok) {
      return { seen: false, last: `/health HTTP ${up.status ?? "unreachable"}` };
    }
  }
  return waitForStatus(step.id, "ok");
}

/** `<script> --sync`: pushes NodeWarden's values (this process's fnox env) to the Worker. */
async function runSync(script: CliScript) {
  say(`...  ${script} --sync`);
  const proc = Bun.spawn(scriptCommand(script, ["--sync"]), {
    cwd: repoRoot,
    env: { ...process.env, REMY_ID_BROWSER: "none" },
    stdin: "ignore",
    stdout: humanOutputFd() === 2 ? 2 : "inherit",
    stderr: "inherit",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc.pid);
  }, SYNC_TIMEOUT_MS);
  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) {
    throw new Error(`${script} --sync timed out`);
  }
  if (code !== 0) {
    throw new Error(`${script} --sync exited ${code}`);
  }
}

/** Sets the item up again, the way its restoreCommand does. */
async function restore(step: SelftestStep) {
  if (step.restore.kind === "rpc") {
    // The Worker sets these up itself (setup.restore); the command-line client also names the
    // sign-in command.
    await (step.id === "cli" ? setupCli() : restoreServerItem(step.id));
  } else if (step.restore.kind === "mcp") {
    await setupMcp();
  } else {
    await runSync(step.restore.script);
  }
}

/** NodeWarden's value of `name`, as fnox put it in this process's environment ("" if absent). */
function env(name: string): string {
  return process.env[name]?.trim() ?? "";
}

/**
 * Before a gentle loop: `--sync` must put back exactly what is live now, so NodeWarden's copy has
 * to be there and be the live one. Returns why the item is skipped, or null to go ahead.
 */
async function preflight(step: SelftestStep, before: SetupStatus): Promise<string | null> {
  if (step.restore.kind !== "sync") {
    return null;
  }
  if (step.id === "turnstile") {
    // Turnstile's kept copy is its Cloudflare widget (cli/turnstile-widget.ts): --sync puts its
    // keys back, so the widget must be there and be the live one.
    const api = cloudflareApi();
    const read = api
      ? await readTurnstileWidget(api, cliSite().clientName, env("TURNSTILE_SITE_KEY") || null)
      : null;
    if (!read || read.kind !== "widget") {
      return `Cloudflare shows no Turnstile widget for --sync to put back (${read?.kind === "unknown" ? read.reason : read ? "none" : "no CLOUDFLARE_API_TOKEN"})`;
    }
    if ((await liveTurnstileSiteKey(remyIdOrigin())) !== read.sitekey) {
      return `the Turnstile widget's site key is not the one the live /sign-in renders (see ${targetCmd("bun run doctor")})`;
    }
    if ((await probeTurnstileSecret(read.secret)) !== "valid") {
      return `Cloudflare does not accept the Turnstile widget's secret (see ${targetCmd("bun run doctor")})`;
    }
    return null;
  }
  const missing = setupItem(step.id).removeKeys.filter((name) => !env(name));
  if (missing.length > 0) {
    return `${cliVault().name} has no ${missing.join(", ")}, so --sync could not put it back`;
  }
  const origin = remyIdOrigin();
  if (step.id === "google") {
    const liveId = googleClientIdFromUrl(await fetchLiveGoogleAuthorizeUrl(origin));
    if (liveId !== env("GOOGLE_CLIENT_ID")) {
      return `${cliVault().name}'s GOOGLE_CLIENT_ID is not the one the live sign-in uses (see ${targetCmd("bun run doctor")})`;
    }
    const secret = await probeGoogleClientSecret(
      env("GOOGLE_CLIENT_ID"),
      env("GOOGLE_CLIENT_SECRET"),
      providerRedirectUris("google", cliSite())[0],
    );
    if (secret !== "valid") {
      return `Google answers "${secret}" for ${cliVault().name}'s GOOGLE_CLIENT_SECRET (see ${targetCmd("bun run doctor")})`;
    }
  } else if (step.id === "core-secrets") {
    // The signed status call already proved NodeWarden's BETTER_AUTH_SECRET is the live one; the
    // Worker reports its first ADMIN_EMAILS entry (who signed requests act as).
    const first = env("ADMIN_EMAILS").split(",")[0]?.trim().toLowerCase();
    if (!before.adminEmail || before.adminEmail.toLowerCase() !== first) {
      return `the live first ADMIN_EMAILS entry is not ${cliVault().name}'s, so --sync would change who is admin`;
    }
  }
  return null;
}

/** Puts a failed item back (twice at most) and says whether it reads ready again. */
async function repair(step: SelftestStep): Promise<boolean> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await restore(step);
    } catch (error) {
      say(`warn putting ${step.id} back failed (attempt ${attempt}): ${errorText(error)}`);
      continue;
    }
    if ((await waitReady(step)).seen) {
      say(`ok   ${step.label} is ready again`);
      return true;
    }
  }
  say(
    `FAIL ${step.label} is NOT ready again: run ${step.restoreCommand}, then ${targetCmd("bun run doctor")}`,
  );
  return false;
}

function skipped(entry: SelftestEntry, reason: string): SelftestResult {
  return {
    id: entry.id,
    label: entry.label,
    outcome: "skipped",
    removed: false,
    missingSeen: false,
    restored: false,
    okSeen: false,
    seconds: null,
    note: reason,
  };
}

/** The item that is mid-loop, so an interrupted run can say what to put back. */
let current: SelftestStep | null = null;

async function runStep(
  step: SelftestStep,
  before: SetupStatus,
  live: boolean,
): Promise<SelftestResult> {
  say(`\n── ${step.label} (${step.id}) ──`);
  const started = performance.now();
  const result: SelftestResult = {
    ...skipped(step, ""),
    outcome: "failed",
    removeCommand: step.removeCommand,
    restoreCommand: step.restoreCommand,
  };
  const finish = () => {
    result.seconds = Math.round((performance.now() - started) / 100) / 10;
    current = null;
    return result;
  };

  let status = before.readiness.find((row) => row.id === step.id)?.status ?? "absent";
  if (status !== "ok" && !live && step.restore.kind !== "sync") {
    // A local dev server's server items can simply be set up first.
    say(`...  ${step.label} is ${status}: setting it up first (${step.restoreCommand})`);
    try {
      await restore(step);
    } catch (error) {
      return { ...skipped(step, `was ${status}; setting it up first failed: ${errorText(error)}`) };
    }
    const ready = await waitForStatus(step.id, "ok");
    if (!ready.seen) {
      return skipped(step, `was ${status} and still reads ${ready.last} after setting it up`);
    }
    result.note = `was ${status}: set up first`;
    status = "ok";
  }
  if (status !== "ok") {
    say(`--   skipped: it was ${status} before the test`);
    return skipped(step, `was ${status} before the test: left alone`);
  }
  const reason = await preflight(step, before);
  if (reason) {
    say(`--   skipped: ${reason}`);
    return skipped(step, reason);
  }

  current = step;
  try {
    say(`...  ${step.removeCommand}`);
    await removeItem(step.id, { ...step.remove });
    result.removed = true;
    const gone = await waitMissing(step);
    result.missingSeen = gone.seen;
    if (!gone.seen) {
      throw new Error(`still ${gone.last} after removal`);
    }
    say(`ok   ${step.label} reads missing; setting it up again: ${step.restoreCommand}`);
    await restore(step);
    result.restored = true;
    const back = await waitReady(step);
    result.okSeen = back.seen;
    if (!back.seen) {
      throw new Error(`still ${back.last} after setting it up again`);
    }
    say(`ok   ${step.label} reads ready again`);
    result.outcome = "passed";
  } catch (error) {
    result.note = [result.note, errorText(error)].filter(Boolean).join("; ");
    say(`FAIL ${step.label}: ${errorText(error)}; putting it back now`);
    result.recovered = await repair(step);
  }
  return finish();
}

function yesNo(result: SelftestResult, value: boolean): string {
  return result.outcome === "skipped" ? "-" : value ? "yes" : "no";
}

function resultText(result: SelftestResult): string {
  if (result.outcome === "skipped") {
    return `skipped: ${result.note}`;
  }
  if (result.outcome === "passed") {
    return result.note ? `passed (${result.note})` : "passed";
  }
  return `FAILED: ${result.note} — ${result.recovered ? "put back, ready again" : `NOT ready: ${result.restoreCommand}`}`;
}

function printTable(results: ReadonlyArray<SelftestResult>) {
  const header = ["item", "removed", "missing seen", "restored", "ok seen", "seconds", "result"];
  const rows = results.map((r) => [
    r.id,
    yesNo(r, r.removed),
    yesNo(r, r.missingSeen),
    yesNo(r, r.restored),
    yesNo(r, r.okSeen),
    r.seconds === null ? "-" : r.seconds.toFixed(1),
    resultText(r),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells: ReadonlyArray<string>) =>
    cells
      .map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i])))
      .join("  ")
      .trimEnd();
  say("");
  say(line(header));
  say(line(widths.map((w, i) => "-".repeat(i === widths.length - 1 ? header[i].length : w))));
  for (const row of rows) {
    say(line(row));
  }
}

/** `bun run prove:exchange` against the local server: passed when every check passed. */
function appsRoundTrip(origin: string): { outcome: "passed" | "failed"; detail: string } {
  say("\napps: adding a throwaway app, signing in through the token exchange, removing it…");
  const done = Bun.spawnSync(scriptCommand("prove-exchange", ["--url", origin]), {
    cwd: repoRoot,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const lines = done.stdout.toString().trim().split("\n");
  const checks = lines.filter((line) => /^(ok|FAIL) /.test(line));
  const failedChecks = checks.filter((line) => line.startsWith("FAIL"));
  return done.exitCode === 0
    ? { outcome: "passed", detail: `${checks.length} checks passed` }
    : {
        outcome: "failed",
        detail:
          failedChecks.join("; ") || done.stderr.toString().trim().split("\n").at(-1) || "failed",
      };
}

/** The Setup CLI (`bun cli/setup.ts <args>`) on this target, in the terminal; its exit code. */
function runSetup(args: ReadonlyArray<string>, env: Record<string, string | undefined>): number {
  return (
    Bun.spawnSync(scriptCommand("setup", args), {
      cwd: repoRoot,
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).exitCode ?? 1
  );
}

/**
 * `-- --from-nothing` (not a protected target): remove-all, the nothing-left check, then the walk from
 * nothing and smoke, each as its own `bun cli/setup.ts` run on this target. The walk starts with
 * none of the vault values remove-all removed (this process read them before). Pauses
 * only where a person must act.
 */
async function fromNothing(flags: { yes: boolean }, walkArgs: ReadonlyArray<string>) {
  const target = cliSite().target;
  if (target.protected) {
    stop(
      `--from-nothing removes the whole environment first: ${target.name} is protected (remy-id.instance.json), so it is never removed by a script.`,
    );
  }
  if (process.env.REMY_ID_URL?.trim()) {
    stop("--from-nothing runs on the deployed target: unset REMY_ID_URL.");
  }
  say(`\n=== Remy ID from nothing — ${target.name} (${target.host}) ===`);
  say("     1. remove-all (every item's remove, newest first) and the nothing-left check");
  say(`     2. the walk from nothing (${walkCmd()}), ending with smoke`);
  // Every answer the walk needs, before anything is removed.
  const walk = fromNothingWalkArgs(walkArgs, {
    adminEmails: process.env.ADMIN_EMAILS,
    terminal: Boolean(process.stdin.isTTY),
  });
  if ("error" in walk) {
    stop(walk.error);
  }
  if (!flags.yes) {
    const answer = await readLine(
      `Type the environment's address (${target.host}) to remove and rebuild it: `,
      false,
      "--yes",
    );
    if (answer.trim().toLowerCase() !== target.host) {
      stop("Cancelled: nothing removed.");
    }
  }
  const started = performance.now();
  if (runSetup(["--remove-all", "--yes"], process.env) !== 0) {
    stop("FAIL remove-all left something (listed above): fix it, then run --from-nothing again.");
  }
  const fresh: Record<string, string | undefined> = { ...process.env };
  for (const name of fnoxProjectNames(FNOX_TOML)) {
    delete fresh[name];
  }
  // The target was named (a protected one never gets here) and confirmed above: the walk starts on it.
  fresh[TARGET_NAMED_ENV] = "1";
  if (runSetup(walk.args, fresh) !== 0) {
    stop(`FAIL the walk from nothing stopped (see above): run it again with ${walkCmd()}.`);
  }
  const minutes = Math.round((performance.now() - started) / 6000) / 10;
  say(
    `\nok   ${target.name}: removed to nothing, set up from nothing, smoke passed (${minutes} min)`,
  );
}

/** `bun run setup:selftest` (`remy-id setup selftest`). */
export async function selftestMain(argv: ReadonlyArray<string> = process.argv.slice(2)) {
  const flags = parseSelftestArgs(argv);
  if ("error" in flags) {
    stop(flags.error);
  }
  if (flags.fromNothing) {
    await fromNothing(flags, walkArgsOf(argv));
    return;
  }
  if (flags.json) {
    humanOutputToStderr();
  }
  const origin = remyIdOrigin();
  const target = cliSite().target;
  const live = isDeployedTarget();
  const wrongTarget = targetError(flags, origin, live, target.name);
  if (wrongTarget) {
    stop(wrongTarget);
  }
  // The same steps, with the commands as a person types them for this target.
  const plan = planSelftest(flags).map((entry) =>
    isSkip(entry)
      ? entry
      : {
          ...entry,
          removeCommand: targetCmd(entry.removeCommand),
          restoreCommand: targetCmd(entry.restoreCommand),
        },
  );

  say(
    `\n=== Remy ID setup selftest — ${origin}${live ? ` (${target.name.toUpperCase()})` : ""} ===`,
  );
  say("Each item: remove → checklist reads missing → set up again → checklist reads ready.");
  const width = Math.max(...plan.map((entry) => entry.id.length));
  for (const entry of plan) {
    say(
      `  ${entry.id.padEnd(width)}  ${isSkip(entry) ? `skip: ${entry.skip}` : `${entry.removeCommand}  →  ${entry.restoreCommand}`}`,
    );
  }

  let before: SetupStatus;
  try {
    before = await adminRpc().setup.status({});
  } catch (error) {
    stop(`Could not read the checklist from ${origin} (nothing changed): ${errorText(error)}`);
  }
  if (!before.adminEmail) {
    stop(`${origin} did not accept this CLI's signed request as an admin (nothing changed).`);
  }

  if (live && !flags.yes && plan.some((entry) => !isSkip(entry))) {
    say(
      `\n${target.name}: each item is briefly off while it is tested (sign-in keeps working by email).`,
    );
    if (plan.some((entry) => entry.id === "mcp" && !isSkip(entry))) {
      say("The MCP client is registered again: connected MCP clients sign in again.");
    }
    if (plan.some((entry) => entry.id === "cli" && !isSkip(entry))) {
      say(
        `The command-line client is registered again: everyone signed in with ${targetCmd("bun run admin login")} signs in again.`,
      );
    }
    const answer = await readLine(
      `Type the ${target.name} host (${target.host}) to run it: `,
      false,
      "--yes",
    );
    if (answer !== target.host) {
      stop("Cancelled: nothing changed.");
    }
  }

  // From here on, a failing step throws instead of exiting, so the item can be put back first.
  throwOnStop();
  process.once("SIGINT", () => {
    say(
      current
        ? `\nInterrupted while testing ${current.label}: put it back with ${current.restoreCommand}`
        : "\nInterrupted between items: nothing is half-removed.",
    );
    process.exit(130);
  });

  const results: Array<SelftestResult> = [];
  for (const entry of plan) {
    results.push(isSkip(entry) ? skipped(entry, entry.skip) : await runStep(entry, before, live));
  }

  // The "add app" item, locally: add → token exchange → remove (each app is its own item).
  const apps = !live && !flags.only ? appsRoundTrip(origin) : null;

  // Ends as it started: everything that was ready (or was set up first) reads ready now.
  const wantReady = new Set<string>([
    ...before.readiness.flatMap((row) => (row.status === "ok" ? [row.id] : [])),
    ...results.flatMap((r) => (r.outcome === "skipped" ? [] : [r.id])),
  ]);
  const after = await adminRpc()
    .setup.status({})
    .catch(() => null);
  const notReady = after
    ? after.readiness.flatMap((row) =>
        wantReady.has(row.id) && row.status !== "ok" ? [row.id] : [],
      )
    : ["(checklist unreachable)"];

  const passed = results.filter((r) => r.outcome === "passed").length;
  const failed = results.filter((r) => r.outcome === "failed").length;
  const skippedCount = results.filter((r) => r.outcome === "skipped").length;
  const ok = failed === 0 && notReady.length === 0 && apps?.outcome !== "failed";

  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          origin,
          target: target.name,
          live,
          ok,
          passed,
          failed,
          skipped: skippedCount,
          notReadyAfter: notReady,
          items: results,
          apps,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    printTable(results);
    if (apps) {
      say(
        `\n${apps.outcome === "passed" ? "ok  " : "FAIL"} apps (add → token exchange → remove): ${apps.detail}`,
      );
    }
    say(
      `\n${ok ? "ok  " : "FAIL"} ${passed} passed, ${failed} failed, ${skippedCount} skipped · ${
        notReady.length === 0
          ? "everything that was ready is ready again"
          : `NOT ready afterwards: ${notReady.join(", ")} (run ${targetCmd("bun run doctor")})`
      }`,
    );
  }
  process.exit(ok ? 0 : 1);
}

if (import.meta.main) {
  await selftestMain();
}
