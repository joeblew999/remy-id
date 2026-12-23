// Core secrets (BETTER_AUTH_SECRET + ADMIN_EMAILS): their teardown, and the live checks around it.
//   bun run setup secrets -- --remove [--yes] [--keep-vault]   (also: bun run setup:secrets -- --remove)
// Without BETTER_AUTH_SECRET the deployed Worker fails closed: Void refuses to build the auth
// instance, so EVERY request (pages, /api/config, /api/rpc, /health) answers HTTP 500 until the
// secret is back. Nobody can sign in, and this CLI's signed oRPC door is down too, so removal and
// restore only use Worker secrets, NodeWarden and public HTTP probes. Never prints secret values.
import { setupItem } from "../src/lib/setup-checklist";
import { REMY_ID_PRIMARY_HOST, REMY_ID_VAULT_FOLDER } from "../src/lib/setup-spec";
import {
  deleteSecret,
  isProductionTarget,
  readLine,
  remyIdOrigin,
  say,
  stop,
  vaultRemove,
  workerSecretNames,
} from "./_lib";

export const CORE_SECRET_NAMES = ["BETTER_AUTH_SECRET", "ADMIN_EMAILS"] as const;

/** Restores the values NodeWarden kept (`--keep-vault`): sessions and OAuth tokens survive. */
export const CORE_SYNC_COMMAND = "bun run setup secrets -- --sync";
/** Fresh setup: new BETTER_AUTH_SECRET (everyone signed out) and a prompt for ADMIN_EMAILS. */
export const CORE_SETUP_COMMAND = "bun run setup secrets";

export interface CoreRemoveOptions {
  /** Skip the typed confirmation (agents and scripts). */
  yes: boolean;
  /** Keep NodeWarden's copies, so `-- --sync` restores the same values. */
  keepVault: boolean;
}

/** HTTP status of the live Worker's /health, or null when it can't be reached at all. */
export async function liveHealthStatus(origin = remyIdOrigin()): Promise<number | null> {
  try {
    const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(10_000) });
    return res.status;
  } catch {
    return null;
  }
}

/**
 * Polls /health until `want` holds (secret changes roll out to the Worker within seconds).
 * Returns the last status seen.
 */
export async function waitForHealth(
  want: (status: number | null) => boolean,
  attempts = 15,
  origin = remyIdOrigin(),
): Promise<{ ok: boolean; status: number | null }> {
  let status: number | null = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    status = await liveHealthStatus(origin);
    if (want(status)) {
      return { ok: true, status };
    }
    await Bun.sleep(3000);
  }
  return { ok: false, status };
}

function onWorker(names: string, key: string): boolean {
  return new RegExp(`\\b${key}\\b`).test(names);
}

export async function removeCoreSecrets(options: CoreRemoveOptions) {
  const item = setupItem("core-secrets");
  if (!isProductionTarget()) {
    stop(
      `${item.label} live in the production Worker's secrets and NodeWarden; a local dev server reads them from fnox. Unset REMY_ID_URL to remove them from production.`,
    );
  }
  const origin = remyIdOrigin();
  const before = workerSecretNames();
  const present = CORE_SECRET_NAMES.filter((name) => onWorker(before, name));

  say(`\nRemove ${item.label} (${origin})`);
  say(`     Deletes ${CORE_SECRET_NAMES.join(" and ")} from the Worker. Until they are back the`);
  say("     Worker refuses every request (HTTP 500): nobody can sign in, the admin pages, MCP and");
  say("     this CLI's signed door are down, and every browser session stops working.");
  if (options.keepVault) {
    say(`     --keep-vault: NodeWarden keeps both values; \`${CORE_SYNC_COMMAND}\` restores them`);
    say("     unchanged, so existing sessions and OAuth tokens keep working afterwards.");
  } else {
    say(`     NodeWarden's copies go to its Trash. \`${CORE_SETUP_COMMAND}\` then makes a NEW`);
    say("     BETTER_AUTH_SECRET (everyone is signed out) and asks for ADMIN_EMAILS.");
    say("     For a quick teardown test, add --keep-vault instead.");
  }
  say("     Don't run `bun run deploy` before restoring: Void's deploy creates a random");
  say("     BETTER_AUTH_SECRET when the Worker has none (NodeWarden's would no longer match).");
  if (present.length === 0) {
    say("--   neither is on the Worker right now");
  }
  if (!options.yes) {
    const answer = readLine(`     Type the production host (${REMY_ID_PRIMARY_HOST}) to confirm: `);
    if (answer !== REMY_ID_PRIMARY_HOST) {
      stop("Cancelled: nothing removed.");
    }
  }

  // ADMIN_EMAILS first: if the second delete fails, users can still sign in (only admins can't).
  for (const name of [...CORE_SECRET_NAMES].reverse()) {
    deleteSecret(name);
  }
  if (!options.keepVault) {
    for (const name of CORE_SECRET_NAMES) {
      const result = await vaultRemove(name, REMY_ID_VAULT_FOLDER);
      if (result === "absent") {
        say(`--   ${name} was not in NodeWarden`);
      } else if (result === "unavailable") {
        say(
          `warn this Mac's vault tooling has no vault:remove task yet: remove ${name} from NodeWarden (${REMY_ID_VAULT_FOLDER}) in the web vault`,
        );
      }
    }
  }

  // Prove it fails closed: the live Worker must stop serving (5xx), not run with a default secret.
  const down = await waitForHealth((status) => status !== null && status >= 500);
  if (down.ok) {
    say(
      `ok   live ${origin}: refuses requests (HTTP ${down.status}) without BETTER_AUTH_SECRET: fails closed`,
    );
  } else {
    say(
      `warn live ${origin}/health still answers HTTP ${down.status ?? "?"}; check again with: bun run doctor`,
    );
  }

  say(`\nTo set it up again: ${options.keepVault ? CORE_SYNC_COMMAND : CORE_SETUP_COMMAND}`);
  if (!options.keepVault) {
    say(
      `     (or restore both items from NodeWarden's Trash in the web vault, then ${CORE_SYNC_COMMAND})`,
    );
  }
}
