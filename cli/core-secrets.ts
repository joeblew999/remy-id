// Core secrets (BETTER_AUTH_SECRET + ADMIN_EMAILS): their teardown, and the live checks around it.
//   bun run setup secrets -- --remove [--yes] [--keep-vault]   (also: bun run setup:secrets -- --remove)
// Without BETTER_AUTH_SECRET the deployed Worker fails closed: Void refuses to build the auth
// instance, so EVERY request (pages, /api/config, /api/rpc, /health) answers HTTP 500 until the
// secret is back. Nobody can sign in, and this CLI's signed oRPC door is down too, so removal and
// restore only use Worker secrets, NodeWarden, D1 through `void db execute` and public HTTP probes.
// Never prints secret values.
//
// A NEW BETTER_AUTH_SECRET (`bun run setup secrets` after a full `-- --remove`) changes more than
// sessions: the jwt plugin's private signing keys are encrypted with it, so they are expired first
// (expireProductionKeys here, expireKeysForNewSecret in cli/core-secrets-plan.ts). OAuth client secrets and
// app tokens are SHA-256 hashes that don't involve the secret, so registered clients keep working.
import type { D1DatabaseLike, D1PreparedResult } from "./d1";
import { JWKS_GRACE_DAYS } from "../src/lib/key-spec";
import { setupItem } from "../src/lib/setup-checklist";
import { REMY_ID_PRIMARY_HOST, REMY_ID_VAULT_FOLDER } from "../src/lib/setup-spec";
import {
  deleteSecret,
  isProductionTarget,
  readLine,
  remyIdOrigin,
  repoRoot,
  run,
  say,
  stop,
  vaultRemove,
  workerSecretNames,
} from "./_lib";
import {
  NEW_SECRET_EFFECTS,
  bulletLines,
  expireKeysForNewSecret,
  firstStatementRows,
  inlineSql,
} from "./core-secrets-plan";

export { NEW_SECRET_EFFECTS };

export const CORE_SECRET_NAMES = ["BETTER_AUTH_SECRET", "ADMIN_EMAILS"] as const;

/** Restores the values NodeWarden kept (`--keep-vault`): sessions, keys and OAuth tokens survive. */
export const CORE_SYNC_COMMAND = "bun run setup secrets -- --sync";
/** Fresh setup: a NEW BETTER_AUTH_SECRET (NEW_SECRET_EFFECTS) and a prompt for ADMIN_EMAILS. */
export const CORE_SETUP_COMMAND = "bun run setup secrets";

/** Who the audit log names for signing keys this terminal expires. */
const CLI_ACTOR = "cli/setup-secrets";

/** Prints `text` as one "- " bullet, wrapped under `indent`. */
export function sayBullet(text: string, indent = "       ") {
  for (const line of bulletLines(text, indent)) {
    say(line);
  }
}

/**
 * D1 through `void db execute --json`, one statement per call. `remote`: the deployed database,
 * through Cloudflare's D1 API with CLOUDFLARE_API_TOKEN (fnox), so it works while the Worker
 * refuses every request. Otherwise this checkout's local dev database.
 */
export function voidD1(remote: boolean, cwd = repoRoot): D1DatabaseLike {
  async function exec<T>(query: string, values: ReadonlyArray<unknown>) {
    const where = remote ? ["--remote", "--yes"] : [];
    const done = run(
      ["bunx", "void", "db", "execute", ...where, "--json", inlineSql(query, values)],
      {
        cwd,
      },
    );
    if (!done.ok) {
      throw new Error((done.err || done.out).trim() || "void db execute failed");
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D1 rows; the caller names their type, as with the real binding
    const result: D1PreparedResult<T> = { results: firstStatementRows(done.out) as Array<T> };
    return result;
  }
  return {
    prepare(query: string) {
      const bound = (values: ReadonlyArray<unknown>) => ({
        first: async <T>() => (await exec<T>(query, values)).results?.[0] ?? null,
        all: <T>() => exec<T>(query, values),
        run: () => exec(query, values),
      });
      return {
        bind: (...values: Array<unknown>) => bound(values),
        all: <T>() => exec<T>(query, []),
      };
    },
  };
}

function keyCount(n: number): string {
  return `${n} signing ${n === 1 ? "key" : "keys"}`;
}

function errorText(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : String(error);
}

/** Escape hatch when a key can't be read (e.g. the secret was replaced some other way). */
export const EXPIRE_KEYS_COMMAND = `${CORE_SETUP_COMMAND} -- --expire-keys`;

/**
 * Expires every live signing key in production D1 for a NEW BETTER_AUTH_SECRET. First pass (before
 * the new secret goes live): stops, with nothing changed, when D1 can't be reached, since pushing
 * the secret anyway would break every token in every app. `again`: the pass after the new secret is
 * live, for keys the OLD secret made while it rolled out (only when it replaced a live secret).
 * `command`: run on its own (`-- --expire-keys`), no secret involved.
 */
export async function expireProductionKeys(
  options: { again?: boolean; command?: boolean } = {},
  db: D1DatabaseLike = voidD1(true),
): Promise<Array<string>> {
  let ids: Array<string>;
  try {
    ids = await expireKeysForNewSecret(db, CLI_ACTOR);
  } catch (error) {
    if (options.again) {
      say(
        `warn could not check production D1 for keys the old secret made meanwhile (${errorText(error)}). If OAuth token requests answer 500 "Failed to decrypt private key", run ${EXPIRE_KEYS_COMMAND}`,
      );
      return [];
    }
    const why = options.command
      ? "Fix D1 access (CLOUDFLARE_API_TOKEN needs D1 edit) and run this again."
      : `Nothing changed: no new BETTER_AUTH_SECRET was made. A new secret can't decrypt the current keys, so every OAuth token request in every app would fail. Fix D1 access (CLOUDFLARE_API_TOKEN needs D1 edit) and run this again, or restore BETTER_AUTH_SECRET from NodeWarden's Trash and run ${CORE_SYNC_COMMAND}.`;
    stop(`Could not expire the signing keys in production D1: ${errorText(error)}\n${why}`);
  }
  if (options.again) {
    say(
      ids.length > 0
        ? `ok   expired ${keyCount(ids.length)} the old secret made while the new one rolled out`
        : "ok   no signing key was made under the old secret meanwhile",
    );
  } else {
    say(
      ids.length > 0
        ? `ok   expired ${keyCount(ids.length)} in production D1: the next token gets a new key; /jwks keeps the old public ${ids.length === 1 ? "key" : "keys"} ${JWKS_GRACE_DAYS} days`
        : "ok   no live signing key in production D1 (the first token makes one)",
    );
  }
  return ids;
}

/**
 * Best effort: the same for this checkout's local dev database, whose keys a new NodeWarden secret
 * can't read either (`bun run dev` signs with it through fnox). Never stops.
 */
export async function expireLocalKeys(db: D1DatabaseLike = voidD1(false)): Promise<void> {
  try {
    const ids = await expireKeysForNewSecret(db, CLI_ACTOR);
    say(
      `ok   expired ${keyCount(ids.length)} in this checkout's local dev database (bun run dev signs with NodeWarden's secret too)`,
    );
  } catch (error) {
    const reason = errorText(error);
    say(
      /no local database/i.test(reason)
        ? "--   no local dev database in this checkout"
        : `warn could not update this checkout's local dev database (${reason})`,
    );
  }
}

/**
 * `bun run setup secrets -- --expire-keys [--local] [--yes]`: expire every live signing key without
 * changing any secret. For keys the current BETTER_AUTH_SECRET can't read (OAuth token requests
 * answer 500 "Failed to decrypt private key"), e.g. after the secret was replaced outside this
 * wizard, or in another checkout's local dev database after a full reset (--local).
 */
export async function expireKeysCommand(options: { local: boolean; yes: boolean }) {
  if (options.local) {
    await expireLocalKeys();
    return;
  }
  if (!isProductionTarget()) {
    stop(
      `Without --local this expires the keys in production D1, but REMY_ID_URL points at ${remyIdOrigin()}. Add --local for this checkout's dev database, or unset REMY_ID_URL.`,
    );
  }
  say(`\nExpire every signing key (${REMY_ID_PRIMARY_HOST}, production D1)`);
  say("     The next token gets a new key under the current BETTER_AUTH_SECRET. Sessions, OAuth");
  say(
    `     clients and app tokens don't change; /jwks keeps the old public keys ${JWKS_GRACE_DAYS} days.`,
  );
  if (!options.yes) {
    const answer = readLine(`     Type the production host (${REMY_ID_PRIMARY_HOST}) to confirm: `);
    if (answer !== REMY_ID_PRIMARY_HOST) {
      stop("Cancelled: nothing changed.");
    }
  }
  await expireProductionKeys({ command: true });
}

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
    say("     unchanged, so sessions, signing keys and OAuth tokens keep working afterwards.");
  } else {
    say(`     NodeWarden's copies go to its Trash. \`${CORE_SETUP_COMMAND}\` then makes a NEW`);
    say("     BETTER_AUTH_SECRET and asks for ADMIN_EMAILS. A new secret means:");
    for (const effect of NEW_SECRET_EFFECTS) {
      sayBullet(effect);
    }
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
