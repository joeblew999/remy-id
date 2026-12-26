// `bun run preflight -- --target <name>` (`remy-id preflight --target <name>`): checks, before the
// walk changes anything, that the Cloudflare token reaches every API the walk uses, that the
// instance's zone is on the account and active, and that Email Sending is available
// (cli/preflight-checks.ts). It changes nothing. On a missing permission it names each one and
// prints a link to Cloudflare's token form with everything the walk needs filled in. The walk runs
// it as its first step (cli/setup-walk.ts), and `remy-id self-host` before it downloads anything.
//
//   --with access   also check Cloudflare Access's permissions (as the walk does when it sets Access up)
//   --json          the report as JSON on stdout (progress on stderr)
//   exit 0 ready, 1 not ready (2: nothing ran, from the target runner)
import { cliTarget, cliVault, humanOutputToStderr, say, targetCmd } from "../lib/_lib";
import { cloudflareApi } from "./cloudflare-api";
import { permissionsFor, tokenAdvice } from "./cloudflare-permissions";
import { checkCloudflare, preflightLines } from "./preflight-checks";
import type { PreflightReport } from "./preflight-checks";
import { answerHelpOrVersion } from "../lib/remy-id-commands";

/** The preflight for this command's target, or why it couldn't run (no token or account). */
export async function runPreflight(): Promise<PreflightReport | { readonly error: string }> {
  const target = cliTarget();
  const api = cloudflareApi();
  if (!api) {
    return {
      error: [
        `CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set (${cliVault().place}).`,
        ...tokenAdvice(permissionsFor(), {
          account: process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || null,
          worker: target.worker,
          zone: target.zone,
        }),
      ].join("\n"),
    };
  }
  return checkCloudflare(api, { target });
}

/**
 * The report's lines, with this command's words (the rerun command, the env store's file).
 * `rerun: false` when the caller (the walk) says what to run next itself.
 */
export function printPreflight(report: PreflightReport, rerun = true) {
  const vault = cliVault();
  for (const line of preflightLines(report, {
    rerun: rerun ? targetCmd("bun run preflight") : null,
    tokenPlace: vault.kind === "env" ? vault.place : null,
  })) {
    say(line);
  }
}

/** `remy-id preflight` / `bun run preflight`. */
export async function preflightMain(args: ReadonlyArray<string> = process.argv.slice(2)) {
  if (answerHelpOrVersion("preflight", args)) {
    return;
  }
  const json = args.includes("--json");
  if (json) {
    humanOutputToStderr();
  }
  const target = cliTarget();
  say(`\n=== Preflight: ${target.name} (https://${target.host}) ===`);
  const report = await runPreflight();
  if ("error" in report) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ ready: false, error: report.error }, null, 2)}\n`);
    }
    say(report.error);
    process.exit(1);
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
  printPreflight(report);
  process.exit(report.ready ? 0 : 1);
}

if (import.meta.main) {
  await preflightMain();
}
