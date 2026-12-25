// `bun run setup access` (`-- --target staging` for staging): Cloudflare Access in front of the
// target's Admin pages and staff procedures (plans/admin-access.md). Each step is idempotent and by
// exact name (cli/admin-access.ts):
//
//   1. Zero Trust is on, and One-time PIN is a login method (added when missing); otherwise it
//      stops and names the one dashboard step.
//   2. The service token `<worker>-cli` (one year; renewed within 30 days of its end), the policies
//      `<worker> staff` (Allow: Remy ID's staff, ADMIN_EMAILS plus those added in /admin/users,
//      by one-time PIN; cli/staff-emails.ts) and `<worker> cli` (Service Auth),
//      and the application `<worker> staff` on the covered paths, 24-hour sessions.
//   3. The token's id and secret into the target's vault folder (CF_ACCESS_CLIENT_ID,
//      CF_ACCESS_CLIENT_SECRET), which the CLIs send from then on (cli/_lib.ts accessHeaders).
//   4. ACCESS_CLI_CLIENT_ID, ACCESS_TEAM_DOMAIN, then ACCESS_AUD on the Worker (`void secret put`),
//      last, so Access is in front before the Worker starts insisting on it.
//   5. The proof: /admin without a token is sent to Access, a CLI call with the token works, one
//      without is refused, and the workers.dev host refuses /admin.
//
//   -- --sync    put the three Worker values again even if they are there
//   -- --remove  the reverse, from the terminal only (cli/setup-remove.ts calls removeAccess): the
//                Worker values first (the Worker stops insisting), then the application, both
//                policies and the token in Cloudflare, then the vault copies; then the nothing-left
//                check. The Worker never holds a token that could remove its own protection.
// Never prints the token's secret.
import { ACCESS_VAULT_NAMES, ACCESS_WORKER_NAMES, adminAccessNames } from "../src/lib/admin-access";
import { setupItem } from "../src/lib/setup-checklist";
import {
  adminRpc,
  cliSite,
  cliVault,
  deleteSecret,
  isDeployedTarget,
  putSecret,
  readLine,
  removeFromVault,
  remyIdOrigin,
  say,
  stop,
  targetCmd,
  vaultSet,
} from "./_lib";
import {
  accessLeftovers,
  askEdge,
  askStaffCall,
  ensureAccess,
  removeAccessPieces,
} from "./admin-access";
import type { EdgeAnswer } from "./admin-access";
import { cloudflareApi } from "./cloudflare-api";
import type { CfApi } from "./cloudflare-api";
import { parseAdminEmails } from "./core-secrets-plan";
import { remyIdStaffEmails } from "./staff-emails";
import type { RemoveOptions } from "./setup-remove";
import { requireWorkerSecretNames, workerSecretsOrGone } from "./worker-state";

function requireApi(): CfApi {
  const api = cloudflareApi();
  if (!api) {
    stop(
      `Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID (run via \`${targetCmd("bun run setup access")}\`).`,
    );
  }
  return api;
}

function hasName(onWorker: string, name: string): boolean {
  return new RegExp(`\\b${name}\\b`).test(onWorker);
}

/** Polls until `want` holds (a new Access application takes a little while to reach every edge). */
async function waitFor(
  ask: () => Promise<EdgeAnswer>,
  want: (answer: EdgeAnswer) => boolean,
): Promise<EdgeAnswer> {
  let answer: EdgeAnswer = "unreachable";
  for (let attempt = 0; attempt < 20; attempt++) {
    answer = await ask();
    if (want(answer)) {
      return answer;
    }
    await Bun.sleep(3000);
  }
  return answer;
}

/** Step 5: the live proof, through the target's own addresses. */
async function prove(): Promise<boolean> {
  const site = cliSite();
  const origin = remyIdOrigin();
  const workersDev = site.origins[1];
  let ok = true;
  const check = (passed: boolean, good: string, bad: string) => {
    say(passed ? `ok   ${good}` : `FAIL ${bad}`);
    ok &&= passed;
  };

  const page = await waitFor(
    () => askEdge(`${origin}/admin`),
    (answer) => answer === "access",
  );
  check(
    page === "access",
    `${origin}/admin without a token is sent to Cloudflare Access`,
    `${origin}/admin without a token answered "${page}", not Access's sign-in: check the application in Zero Trust → Access → Applications`,
  );

  const call = await waitFor(
    () => askStaffCall(origin),
    (answer) => answer === "access" || answer === "refused",
  );
  check(
    call === "access" || call === "refused",
    "a CLI call without the service token is refused",
    `a CLI call without the service token answered "${call}"`,
  );

  // With the token: the signed CLI, the way every later command calls.
  let row: { status: string; detail: string } | undefined;
  for (let attempt = 0; attempt < 10 && row?.status !== "ok"; attempt++) {
    const status = await adminRpc()
      .setup.status({})
      .catch(() => null);
    row = status?.readiness.find((r) => r.id === "access");
    if (row?.status !== "ok") {
      await Bun.sleep(3000);
    }
  }
  check(
    row?.status === "ok",
    `a CLI call with the service token works (live: ${row?.detail ?? ""})`,
    `a CLI call with the service token did not reach a ready Access row (${row ? `${row.status}: ${row.detail}` : "no answer"}); check again with ${targetCmd("bun run doctor")}`,
  );

  // No Access on the workers.dev host (D6): the Worker's own check must refuse it there. Only
  // when the instance names its workers.dev subdomain (remy-id.instance.json).
  if (workersDev) {
    const bare = await waitFor(
      () => askEdge(`${workersDev}/admin`),
      (answer) => answer === "refused",
    );
    check(
      bare === "refused",
      `${workersDev}/admin (no Access there) is refused by the Worker`,
      `${workersDev}/admin answered "${bare}", not a refusal: the Worker is not checking Access tokens yet`,
    );
  }
  return ok;
}

async function setUp(sync: boolean) {
  const site = cliSite();
  const target = site.target;
  if (!isDeployedTarget()) {
    stop(
      `Cloudflare Access protects ${target.name}'s own addresses; a local dev server has none. Unset REMY_ID_URL to set it up on ${target.name}.`,
    );
  }
  const api = requireApi();
  const onWorker = await requireWorkerSecretNames();
  if (!parseAdminEmails(process.env.ADMIN_EMAILS ?? "")) {
    stop(
      `ADMIN_EMAILS is not in ${cliVault().place}: the staff policy is made from it. Run ${targetCmd("bun run setup secrets")} first.`,
    );
  }
  // ADMIN_EMAILS plus the staff added in /admin/users: run this again after staff change there.
  const staff = await remyIdStaffEmails();
  if (staff.warning) {
    say(`warn ${staff.warning}`);
  }
  const names = adminAccessNames(target);
  say(`\nCloudflare Access in front of ${target.name}'s Admin (${target.host})`);
  say(
    `     application "${names.application}", token "${names.serviceToken}", staff: ${staff.emails.join(",")}`,
  );

  const [idName, secretName] = ACCESS_VAULT_NAMES;
  const result = await ensureAccess(api, target, {
    adminEmails: staff.emails,
    vault: {
      clientId: process.env[idName]?.trim() ?? "",
      clientSecret: process.env[secretName]?.trim() ?? "",
    },
    say,
  });
  if (!result.ok) {
    stop(result.problem);
  }

  if (result.newSecret) {
    await vaultSet(idName, result.clientId);
    await vaultSet(secretName, result.newSecret);
    say(`ok   stored ${idName} and ${secretName} in ${cliVault().place}`);
  }

  // Last, and ACCESS_AUD last of all: the check starts once it and the team domain are there.
  const values: Record<(typeof ACCESS_WORKER_NAMES)[number], string> = {
    ACCESS_CLI_CLIENT_ID: result.clientId,
    ACCESS_TEAM_DOMAIN: result.teamDomain,
    ACCESS_AUD: result.aud,
  };
  const putAll = sync || result.changed || result.newSecret !== null;
  for (const name of ACCESS_WORKER_NAMES) {
    if (putAll || !hasName(onWorker, name)) {
      await putSecret(name, values[name]);
    } else {
      say(
        `ok   ${name} already on the Worker (${targetCmd("bun run setup access -- --sync")} puts it again)`,
      );
    }
  }

  say("\n...  proving it live");
  if (!(await prove())) {
    process.exitCode = 1;
  }
  say(
    `\nStaff now sign in twice: Cloudflare's one-time PIN, then Remy ID. Remove it with: ${targetCmd("bun run setup access -- --remove")}`,
  );
}

/**
 * `bun run setup access -- --remove` (also remove-all's "access" step): the Worker values first,
 * then the Cloudflare side (unless keepProvider), then the vault copies (unless keepVault), then
 * the nothing-left check.
 */
export async function removeAccess(options: RemoveOptions): Promise<void> {
  const item = setupItem("access");
  const target = cliSite().target;
  if (!isDeployedTarget()) {
    stop(
      `${item.label} lives in the ${target.name} Worker's secrets, Cloudflare and ${cliVault().name}. Unset REMY_ID_URL to remove it from ${target.name}.`,
    );
  }
  say(`\nRemove ${item.label} (${remyIdOrigin()})`);
  say(`     ${item.removeNote}`);
  if (options.keepProvider) {
    say("     --keep-provider: the Access application, policies and token stay in Cloudflare.");
  }
  if (options.keepVault) {
    say(`     --keep-vault: ${cliVault().name} keeps the service token.`);
  }
  if (!options.yes) {
    const word = item.removeLabel.toLowerCase();
    if ((await readLine(`     Type "${word}" to confirm: `, false, "--yes")) !== word) {
      stop("Cancelled: nothing removed.");
    }
  }

  // 1. The Worker stops insisting (ACCESS_AUD first: the check is off once it is gone).
  const worker = await workerSecretsOrGone();
  if ("gone" in worker) {
    say(`--   ${worker.gone}`);
  } else {
    for (const name of [...ACCESS_WORKER_NAMES].reverse()) {
      if (hasName(worker.names, name)) {
        await deleteSecret(name);
      } else {
        say(`--   ${name} was not on the Worker`);
      }
    }
  }

  // 2. Cloudflare: the application, both policies, the token.
  const api = options.keepProvider ? null : requireApi();
  if (api) {
    const steps = await removeAccessPieces(api, target, say);
    if (steps.some((step) => step.outcome === "failed")) {
      process.exitCode = 1;
    }
    if (steps.some((step) => step.outcome === "removed")) {
      // Until the edge drops the application, a call without the token is still refused: keep
      // the vault copy until then, so the next command still gets through.
      const page = await waitFor(
        () => askEdge(`${remyIdOrigin()}/admin`),
        (answer) => answer !== "access",
      );
      say(
        page === "access"
          ? "warn the edge still sends /admin to Access: it can take a minute to go"
          : `ok   ${remyIdOrigin()}/admin is no longer sent to Access`,
      );
    }
  }

  // 3. The vault's copy of the token.
  if (!options.keepVault) {
    await removeFromVault(ACCESS_VAULT_NAMES);
  }

  // 4. Nothing left?
  if (api) {
    const left = await accessLeftovers(api, target);
    for (const leftover of left) {
      say(`${leftover.expected ? "--  " : "LEFT"} ${leftover.where}: ${leftover.what}`);
    }
    if (left.some((leftover) => !leftover.expected)) {
      process.exitCode = 1;
    } else {
      say(`ok   nothing of ${target.worker}'s Access is left in Cloudflare`);
    }
  }
  say(`\nTo set it up again: ${targetCmd(item.command ?? "bun run setup access")}`);
}

/** `bun run setup access [-- --sync | --remove …]`, also a step of the walk. */
export async function setupAccessMain(argv: ReadonlyArray<string> = process.argv.slice(2)) {
  const args = new Set(argv);
  if (args.has("--remove")) {
    await removeAccess({
      yes: args.has("--yes"),
      keepVault: args.has("--keep-vault"),
      keepProvider: args.has("--keep-provider"),
    });
  } else {
    await setUp(args.has("--sync"));
  }
}

if (import.meta.main) {
  await setupAccessMain();
}
