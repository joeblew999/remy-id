// `remy-id self-host --target <name>` (`bun run self-host`): Remy ID on the operator's own
// Cloudflare account from a release, with no checkout, Bun or Void (plans/product.md stage 5; the
// bar is `npx sigillo self-host`). The instance file (`remy-id init` writes one) names the domain
// and environments; the secrets store hands over the Cloudflare token.
//
//   0. The preflight (cli/preflight.ts): the Cloudflare token reaches every API the walk uses, the
//      zone is active and Email Sending available, before anything is downloaded or changed
//      (`--skip-preflight` skips it).
//   1. The release's Worker bundle (cli/bundle.ts): this binary's version from GitHub Releases, or
//      `--bundle <file>` with its `.sha256` beside it; its sha256 checked either way.
//   2. The walk (cli/setup-walk.ts), every step through Cloudflare's API: the store, the core
//      secrets, Email Sending (asked, or `--onboard-email`), the first deploy (D1, KV, queues,
//      migrations, assets, the Worker, its domain, crons and consumers), the secrets on the Worker,
//      Turnstile, Google and Apple (optional), MCP, Access (optional), smoke.
//
// The same command later updates: the walk skips what is done, and the deploy step runs only the
// migrations the database hasn't run, keeps the Worker's secrets (never a new BETTER_AUTH_SECRET)
// and never touches the data. A release whose migrations drop what an older one reads names the
// lowest release it upgrades (cli/bundle.ts planUpdate): self-host refuses to skip past it and says
// which to install first.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { cliTarget, readLine, say, stop } from "./lib/_lib";
import { compareVersions } from "./cloudflare/bundle";
import { downloadReleaseBundle, loadBundleFile, releasesDir } from "./cloudflare/bundle-deploy";
import { answerHelpOrVersion } from "./lib/remy-id-commands";
import { BUNDLE_ENV, cliCommand, cliVersion } from "./lib/runtime";
import { preflightStep, runWalk, walkFlags } from "./setup/setup-walk";
import { TARGET_NAMED_ENV } from "./lib/target-args";

function flagValue(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** `remy-id self-host` / `bun run self-host`. */
export async function selfHostMain(args: ReadonlyArray<string> = process.argv.slice(2)) {
  if (answerHelpOrVersion("self-host", args)) {
    return;
  }
  const target = cliTarget();
  // As the walk: only on a target someone named, or typed in a terminal.
  if (process.env[TARGET_NAMED_ENV] !== "1") {
    const typed = await readLine(
      `     Self-host sets up ${target.name} (${target.host}). Type its name to go on: `,
      false,
      `--target ${target.name}`,
    );
    if (typed.trim() !== target.name) {
      stop("Cancelled: nothing changed.");
    }
  }
  // The token's permissions before anything is downloaded or changed (the walk then skips it).
  const flags = walkFlags(args);
  say(`\n=== Preflight: ${target.name} (https://${target.host}) ===`);
  await preflightStep(flags, cliCommand(`bun run self-host -- --target ${target.name}`));
  const version = cliVersion();
  const named = flagValue(args, "--bundle");
  let path: string;
  if (named) {
    path = resolve(named);
    if (!existsSync(path)) {
      stop(`No bundle at ${path}.`);
    }
  } else {
    say(`...  downloading release ${version}'s Worker bundle from GitHub`);
    path = await downloadReleaseBundle(version, releasesDir()).catch((error: unknown) =>
      stop(error instanceof Error ? error.message : String(error)),
    );
  }
  let bundle;
  try {
    bundle = loadBundleFile(path, flagValue(args, "--sha256"));
  } catch (error) {
    stop(error instanceof Error ? error.message : String(error));
  }
  say(
    `ok   bundle checked: release ${bundle.version} (${bundle.commit || "commit unknown"}), sha256 matches`,
  );
  if (compareVersions(bundle.version, version) !== 0) {
    say(
      `note the bundle is release ${bundle.version} and this remy-id is ${version}: the bundle's own remy-id knows its steps best`,
    );
  }
  // Every step from here on (and the processes it starts) deploys this bundle through the API.
  process.env[BUNDLE_ENV] = path;
  say(`\n=== Self-host Remy ID ${bundle.version}: ${target.name} at https://${target.host} ===`);
  await runWalk({ ...flags, skipPreflight: true });
}

if (import.meta.main) {
  await selfHostMain();
}
