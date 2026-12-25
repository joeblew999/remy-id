// `bun run setup -- --remove-all --target <name> [--yes] [--keep-data]`: takes a whole environment
// down, so that "from nothing to full" can be proven (`bun run setup:selftest -- --from-nothing`).
// The order and the rules are cli/environment-plan.ts; this file supplies the real effects, each one
// the item's own remove:
//
//   apps, email codes, MCP,   the same oRPC procedures as `bun run setup <item> -- --remove`
//   the try-it page client
//   core secrets, Turnstile,  cli/core-secrets.ts and cli/setup-remove.ts (Worker secrets with
//   Google, Apple             `void secret delete`, NodeWarden items to its Trash, provider side)
//   Cloudflare Access         cli/setup-access.ts removeAccess (Worker values, then Cloudflare's
//                             application, policies and token, then the vault copies)
//   first deploy              cli/environment.ts removeDeployment (`void secret delete`, `void domain
//                             delete`, then the Worker, queues, KV and D1 through Cloudflare's API)
//   email sending             cli/environment.ts removeEmailSending
//
// Refuses a protected environment outright (remy-id.instance.json; ours: production), and asks for
// the environment's address before anything else. Unless the data is kept (--keep-data) or
// --no-backup says not to, the D1 database is exported to .remy-id/backups/ first (cli/backup.ts),
// and a failed backup removes nothing. Already-gone items are reported as gone, so it
// can be run again.
// `bun run setup deploy -- --remove` and `bun run setup email -- --remove` run one of the two new
// items alone.
import { setupItem } from "../src/lib/setup-checklist";
import type { SetupItemId } from "../src/lib/setup-checklist";
import type { DeployTarget } from "../src/lib/deploy-targets";
import { rpcErrorMessage } from "../src/lib/rpc-errors";
import {
  adminRpc,
  cliTarget,
  cliVault,
  readLine,
  remyIdOrigin,
  requireAnswerable,
  say,
  stop,
  targetCmd,
  throwOnStop,
  tryWorkerSecretNames,
  vaultRemove,
  voidRun,
  walkCmd,
} from "./_lib";
import { CLOUDFLARE_IDS_FILE, recordIds, recordedIds } from "./cloudflare-ids";
import { cloudflareApi } from "./cloudflare-api";
import type { CfApi } from "./cloudflare-api";
import { accessLeftovers } from "./admin-access";
import { removeCoreSecrets } from "./core-secrets";
import {
  cloudflareLeftovers,
  findWidgets,
  findWorker,
  removeDeployment,
  removeEmailSending,
} from "./environment";
import type { EnvironmentEffects, Leftover, StepReport } from "./environment";
import { removeAll } from "./environment-plan";
import type { RemovableStep } from "./environment-plan";
import { FNOX_TOML } from "./fnox-file";
import { backupDatabase, backupsDir } from "./backup";
import { apiVoidCommands } from "./bundle-deploy";
import { shownPath } from "./env-store";
import { viaCloudflareApi } from "./runtime";
import { cliSignInLeft, forgetCliSignIns } from "./setup-cli";
import { removeItem } from "./setup-remove";
import { fnoxProjectNames } from "./target-args";

function requireApi(): CfApi {
  const api = cloudflareApi();
  if (!api) {
    stop(
      "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing (they come from the secrets store).",
    );
  }
  return api;
}

function environmentEffects(api: CfApi): EnvironmentEffects {
  return {
    api,
    runVoid: viaCloudflareApi() ? apiVoidCommands(api, cliTarget()) : (args) => voidRun(args),
    say,
  };
}

/** The names the target's NodeWarden folder holds for Remy ID (fnox.toml's `project` secrets). */
function projectNames(): Array<string> {
  return fnoxProjectNames(FNOX_TOML);
}

const done = (what: string, detail = "see above"): Array<StepReport> => [
  { what, outcome: "removed", detail },
];
const gone = (what: string, detail: string): Array<StepReport> => [
  { what, outcome: "gone", detail },
];

/** Is anything of a terminal item left: its values in NodeWarden or on the Worker? */
function anyLeft(id: SetupItemId, onWorker: string): boolean {
  const item = setupItem(id);
  return [...item.removeKeys, ...(item.optionalKeys ?? [])].some(
    (name) => Boolean(process.env[name]?.trim()) || new RegExp(`\\b${name}\\b`).test(onWorker),
  );
}

/**
 * Does the Worker answer at its address? A Worker can hold its secrets and still not answer: its
 * domain not live yet, a half-made environment, or the fake Cloudflare. The removes that go
 * through the Worker (apps, email codes, the MCP client) need it to answer; when it doesn't,
 * what they would delete goes with the D1 database.
 */
async function workerAnswers(): Promise<boolean> {
  try {
    const res = await fetch(`${remyIdOrigin()}/health`, { signal: AbortSignal.timeout(10_000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function removeOne(
  id: RemovableStep,
  target: DeployTarget,
  api: CfApi,
  keepData: boolean,
): Promise<Array<StepReport>> {
  const options = { yes: true, keepVault: false, keepProvider: false };
  const worker = await findWorker(api, target);
  const listed = worker.kind === "deployed" ? await tryWorkerSecretNames() : { error: "no Worker" };
  const onWorker = "names" in listed ? listed.names : "";
  const serving =
    worker.kind === "deployed" &&
    /\bBETTER_AUTH_SECRET\b/.test(onWorker) &&
    (id === "apps" || id === "email-otp" || id === "mcp" || id === "cli" || id === "docs-try"
      ? await workerAnswers()
      : true);
  switch (id) {
    case "apps": {
      if (keepData) {
        return [{ what: "apps", outcome: "kept", detail: "--keep-data: kept with the database" }];
      }
      if (!serving) {
        return gone("apps", "the Worker doesn't answer: they go with the D1 database");
      }
      const rpc = adminRpc();
      const { apps } = await rpc.apps.list({});
      if (apps.length === 0) {
        return gone("apps", "none registered");
      }
      const reports: Array<StepReport> = [];
      for (const app of apps) {
        const removed = await rpc.apps
          .remove({ id: app.id })
          .then(() => "removed" as const)
          .catch((error: unknown) => rpcErrorMessage(error));
        reports.push({
          what: `app ${app.id}`,
          outcome: removed === "removed" ? "removed" : "failed",
          detail: removed === "removed" ? "its clients and tokens deleted" : removed,
        });
        say(`${removed === "removed" ? "ok  " : "FAIL"} app ${app.id}`);
      }
      return reports;
    }
    case "email-otp": {
      if (keepData) {
        return [
          { what: "email codes", outcome: "kept", detail: "--keep-data: the switch stays in D1" },
        ];
      }
      if (!serving) {
        return gone(
          "email codes",
          "the Worker doesn't answer: the switch goes with the D1 database",
        );
      }
      await removeItem("email-otp", options);
      return done("email codes");
    }
    case "mcp": {
      if (serving) {
        await removeItem("mcp", options);
        return done("MCP client");
      }
      if (keepData) {
        return [
          {
            what: "MCP client",
            outcome: "kept",
            detail:
              "--keep-data: the Worker doesn't answer, so the client stays in D1 with its keys",
          },
        ];
      }
      // No Worker to delete the client from (it goes with D1): an older setup's copies still go.
      const mcpItem = setupItem("mcp");
      const left = [...mcpItem.removeKeys, ...(mcpItem.optionalKeys ?? [])].filter((name) =>
        process.env[name]?.trim(),
      );
      if (left.length === 0) {
        return gone("MCP client", `the Worker doesn't answer and nothing is in ${cliVault().name}`);
      }
      for (const name of left) {
        await vaultRemove(name, target.vaultFolder);
      }
      return done(
        "MCP client",
        `${left.join(", ")} to ${cliVault().removedTo}; the client goes with D1`,
      );
    }
    case "cli": {
      if (serving) {
        await removeItem("cli", options);
        return done("command-line sign-in");
      }
      // No Worker to delete the client from (it goes with D1): this computer's sign-in still goes.
      const local = forgetCliSignIns();
      return local.startsWith("ok")
        ? done("command-line sign-in", "this computer's sign-in file; the client goes with D1")
        : gone("command-line sign-in", "no Worker serving and no sign-in on this computer");
    }
    case "docs-try": {
      // In D1 only, no secret anywhere: the Worker deletes it, else it goes with the database.
      if (!serving) {
        return gone(
          "try-it page client",
          "the Worker doesn't answer: it goes with the D1 database",
        );
      }
      await removeItem("docs-try", options);
      return done("try-it page client");
    }
    case "alerts": {
      if (!anyLeft("alerts", onWorker)) {
        return gone("alert webhook", `nothing on the Worker or in ${cliVault().name}`);
      }
      await removeItem("alerts", options);
      return done("alert webhook");
    }
    case "access": {
      const cloud = await accessLeftovers(api, target);
      if (!anyLeft("access", onWorker) && cloud.every((left) => left.expected)) {
        return gone(
          "Cloudflare Access",
          `nothing on the Worker, in ${cliVault().name} or in Cloudflare`,
        );
      }
      await removeItem("access", options);
      return done("Cloudflare Access");
    }
    case "turnstile": {
      const widgets = await findWidgets(api, target);
      if (!anyLeft("turnstile", onWorker) && !widgets.error && widgets.items.length === 0) {
        return gone("Turnstile", `no keys and no "${target.worker}" widget`);
      }
      await removeItem("turnstile", options);
      return done("Turnstile");
    }
    case "google":
    case "apple": {
      if (!anyLeft(id, onWorker)) {
        return gone(
          id === "google" ? "Google" : "Apple",
          `nothing in ${cliVault().name} or on the Worker (the provider side was removed with them)`,
        );
      }
      await removeItem(id, options);
      return done(id === "google" ? "Google" : "Apple");
    }
    case "core-secrets": {
      if (!anyLeft("core-secrets", onWorker)) {
        return gone("core secrets", `nothing in ${cliVault().name} or on the Worker`);
      }
      await removeCoreSecrets(options);
      return done("core secrets");
    }
    case "deploy": {
      const result = await removeDeployment(
        target,
        recordedIds(target.name),
        environmentEffects(api),
        {
          keepData,
        },
      );
      if (recordIds(target.name, result.ids)) {
        say(`ok   cleared ${target.name}'s ids in ${CLOUDFLARE_IDS_FILE}: commit it`);
      }
      return result.steps;
    }
    case "email":
      return [await removeEmailSending(target, { api, say })];
  }
}

/** Everything of the target still in Cloudflare, the vault or the providers. */
export async function environmentLeftovers(
  api: CfApi,
  target: DeployTarget,
  keepData: boolean,
): Promise<Array<Leftover>> {
  const left = await cloudflareLeftovers(api, target, { keepData });
  for (const name of projectNames()) {
    if (process.env[name]?.trim()) {
      left.push({ where: "vault", what: `${name} in ${cliVault().place}` });
    }
  }
  // The command-line sign-in kept beside the instance file (setup item `cli`).
  const signIn = cliSignInLeft();
  if (signIn) {
    left.push({ where: "vault", what: signIn });
  }
  left.push({
    where: "provider",
    what: "Google's OAuth client and Apple's Services ID and key: no API lists them; their removes confirmed with Google and Apple that the old ones are refused",
    expected: true,
  });
  return left;
}

/** A person typed the environment's address (what remy-id.instance.json derives for it). */
async function confirmedHost(target: DeployTarget): Promise<boolean> {
  const answer = await readLine(
    `     Type the environment's address (${target.host}) to confirm: `,
    false,
    "--yes",
  );
  return answer.trim().toLowerCase() === target.host;
}

export interface RemoveAllFlags {
  yes: boolean;
  keepData: boolean;
  /** `--no-backup`: remove the data without exporting it first. */
  noBackup?: boolean;
}

/** The D1 backup before a remove (cli/backup.ts), as remove-all's effect. */
async function backupFirst(
  api: CfApi,
  target: DeployTarget,
): Promise<{ ok: true; detail: string } | { ok: false; problem: string }> {
  try {
    const result = await backupDatabase(api, target, backupsDir());
    return {
      ok: true,
      detail:
        result.kind === "saved"
          ? `${target.database.name} backed up to ${shownPath(result.path)}`
          : `nothing to back up (${result.detail})`,
    };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

/** Runs remove-all on the runner's target; returns true when nothing (unexpected) is left. */
export async function runRemoveAll(flags: RemoveAllFlags): Promise<boolean> {
  const target = cliTarget();
  const api = target.protected ? null : requireApi();
  if (!flags.yes && !target.protected) {
    requireAnswerable(`Type the environment's address (${target.host}) to remove it`, "--yes");
  }
  // One item's stop() must not end the run: it is reported and the next item runs.
  throwOnStop();
  const result = await removeAll(
    target,
    {
      say,
      ask: (prompt) => readLine(prompt, false, "--yes"),
      removeItem: (id) => (api ? removeOne(id, target, api, flags.keepData) : Promise.resolve([])),
      leftovers: () =>
        api ? environmentLeftovers(api, target, flags.keepData) : Promise.resolve([]),
      ...(api && !flags.noBackup ? { backup: () => backupFirst(api, target) } : null),
    },
    { ...flags, vault: cliVault() },
  );
  if (result.ok) {
    say(`\nSet it up again from nothing: ${walkCmd()}`);
  }
  return result.ok;
}

/** `bun run setup deploy -- --remove [--keep-data] [--yes]`: the first deploy's remove alone. */
export async function removeDeploymentItem(flags: RemoveAllFlags): Promise<boolean> {
  const target = cliTarget();
  if (target.protected) {
    stop(
      `${target.name} is protected (remy-id.instance.json): its Worker, D1 and KV are never removed by a script.`,
    );
  }
  say(`\nRemove ${target.name}'s deployment: Worker ${target.worker}, domain ${target.host},`);
  say(
    `     queues, KV ${target.kvTitle}${flags.keepData ? "" : ` and D1 ${target.database.name} with every row`}.`,
  );
  if (!flags.yes && !(await confirmedHost(target))) {
    stop("Cancelled: nothing removed.");
  }
  const api = requireApi();
  if (!flags.keepData && !flags.noBackup) {
    const backup = await backupFirst(api, target);
    if (!backup.ok) {
      stop(
        `The backup failed (${backup.problem}): nothing removed. Run it again, or pass --no-backup to remove without one.`,
      );
    }
    say(`ok   ${backup.detail}`);
  }
  const result = await removeDeployment(
    target,
    recordedIds(target.name),
    environmentEffects(api),
    flags,
  );
  if (recordIds(target.name, result.ids)) {
    say(`ok   cleared ${target.name}'s ids in ${CLOUDFLARE_IDS_FILE}: commit it`);
  }
  say(`\nTo set it up again: ${walkCmd()}`);
  return result.steps.every((step) => step.outcome !== "failed");
}

/** `bun run setup email -- --remove [--yes]`: the email sending subdomain's remove alone. */
export async function removeEmailItem(flags: Pick<RemoveAllFlags, "yes">): Promise<boolean> {
  const target = cliTarget();
  if (target.protected) {
    stop(
      `${target.name} is protected (remy-id.instance.json): its email sending subdomain is never removed by a script.`,
    );
  }
  say(
    `\nRemove ${target.host} from Cloudflare Email Sending (sending off, its DNS records deleted).`,
  );
  if (!flags.yes && !(await confirmedHost(target))) {
    stop("Cancelled: nothing removed.");
  }
  const step = await removeEmailSending(target, { api: requireApi(), say });
  say(`\nTo set it up again: ${targetCmd("bun run setup email")}`);
  return step.outcome !== "failed";
}
