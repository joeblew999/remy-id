// Core secrets (BETTER_AUTH_SECRET + ADMIN_EMAILS, plus TEST_SIGN_IN where the target's fnox profile
// turns it on, as staging's does): their teardown, and the live checks around it. On the target
// the runner picked (cli/target.ts): its Worker, its D1, its NodeWarden folder.
//   bun run setup secrets -- --remove [--yes] [--keep-vault] [--target staging]
// Without BETTER_AUTH_SECRET the deployed Worker fails closed: Void refuses to build the auth
// instance, so EVERY request (pages, /api/rpc, /health) answers HTTP 500 until the
// secret is back. Nobody can sign in, and this CLI's signed oRPC door is down too, so removal and
// restore only use Worker secrets, NodeWarden, D1 through `void db execute` and public HTTP probes.
// Never prints secret values.
//
// A NEW BETTER_AUTH_SECRET (`bun run setup secrets` after a full `-- --remove`) changes more than
// sessions: the jwt plugin's private signing keys are encrypted with it, so they are expired first
// (expireTargetKeys here, expireKeysForNewSecret in cli/core-secrets-plan.ts). OAuth client secrets and
// app tokens are SHA-256 hashes that don't involve the secret, so registered clients keep working.
import type { D1DatabaseLike, D1PreparedResult } from "../cloudflare/d1";
import { JWKS_GRACE_DAYS } from "../../server/lib/auth/key-spec";
import { setupItem } from "../../server/lib/setup/setup-checklist";
import {
  cliSite,
  cliTarget,
  cliVault,
  deleteSecret,
  isDeployedTarget,
  readLine,
  removeFromVault,
  remyIdOrigin,
  say,
  stop,
  targetCmd,
  voidRun,
} from "../lib/_lib";
import {
  NEW_SECRET_EFFECTS,
  bulletLines,
  expireKeysForNewSecret,
  firstStatementRows,
  inlineSql,
  parseAdminEmails,
} from "./core-secrets-plan";
import { targetApiD1 } from "../cloudflare/cloudflare-deploy";
import { cloudflareApi } from "../cloudflare/cloudflare-api";
import { viaCloudflareApi } from "../lib/runtime";
import { workerSecretsOrGone } from "../cloudflare/worker-state";

export { NEW_SECRET_EFFECTS };

export const CORE_SECRET_NAMES = ["BETTER_AUTH_SECRET", "ADMIN_EMAILS"] as const;

/**
 * Worker values the target's fnox profile sets itself, not NodeWarden (fnox.toml): staging's
 * TEST_SIGN_IN=on. They go onto the Worker with the core secrets and come off with them. The target
 * runner hands a command only its profile's values, so production (whose profile sets none) never
 * gets one from a shell.
 */
export const PROFILE_WORKER_VALUES = ["TEST_SIGN_IN"] as const;

/** The profile values this target sets (empty on production). */
export function profileWorkerValues(): Array<string> {
  return PROFILE_WORKER_VALUES.filter((name) => Boolean(process.env[name]?.trim()));
}

/** Restores the values NodeWarden kept (`--keep-vault`): sessions, keys and OAuth tokens survive. */
export const CORE_SYNC_COMMAND = "bun run setup secrets -- --sync";
/** Fresh setup: a NEW BETTER_AUTH_SECRET (NEW_SECRET_EFFECTS) and a prompt for ADMIN_EMAILS. */
export const CORE_SETUP_COMMAND = "bun run setup secrets";

/** Who the audit log names for signing keys this terminal expires. */
const CLI_ACTOR = "cli/setup-secrets";

/** 32 random bytes as base64: a new BETTER_AUTH_SECRET (never printed). */
export function randomSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64");
}

/** Asks for ADMIN_EMAILS in a terminal; undefined when there's no terminal to ask in. */
export async function promptAdminEmails(): Promise<string | undefined> {
  if (!process.stdin.isTTY) {
    return undefined;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = await readLine(
      "     ADMIN_EMAILS (comma-separated admin emails): ",
      false,
      "--admin <emails>",
    );
    const parsed = parseAdminEmails(answer);
    if (parsed) {
      return parsed;
    }
    say("     That doesn't look like a list of emails, e.g. you@example.com,ops@example.com");
  }
  return undefined;
}

/** Prints `text` as one "- " bullet, wrapped under `indent`. */
export function sayBullet(text: string, indent = "       ") {
  for (const line of bulletLines(text, indent)) {
    say(line);
  }
}

/**
 * D1 through `void db execute --json`, one statement per call. `remote`: the target's deployed
 * database (void.config.ts reads REMY_ID_TARGET), through Cloudflare's D1 API with
 * CLOUDFLARE_API_TOKEN (fnox), so it works while the Worker refuses every request. Otherwise this
 * checkout's local dev database.
 */
export function voidD1(remote: boolean): D1DatabaseLike {
  // Outside a checkout (or under `remy-id self-host`): the same D1 API, called directly.
  if (remote && viaCloudflareApi()) {
    const api = cloudflareApi();
    if (!api) {
      stop("CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing: can't reach the target's D1.");
    }
    return targetApiD1(api);
  }
  async function exec<T>(query: string, values: ReadonlyArray<unknown>) {
    const where = remote ? ["--remote", "--yes"] : [];
    const done = voidRun(["db", "execute", ...where, "--json", inlineSql(query, values)], {
      what: "Expiring the signing keys (`void db execute`)",
    });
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

/** "D1 remy-id-staging-db": the target's database, as messages name it. */
function targetDb(): string {
  return `D1 ${cliTarget().database.name}`;
}

/**
 * Expires every live signing key in the target's D1 for a NEW BETTER_AUTH_SECRET. First pass (before
 * the new secret goes live): stops, with nothing changed, when D1 can't be reached, since pushing
 * the secret anyway would break every token in every app. `again`: the pass after the new secret is
 * live, for keys the OLD secret made while it rolled out (only when it replaced a live secret).
 * `command`: run on its own (`-- --expire-keys`), no secret involved.
 */
export async function expireTargetKeys(
  options: { again?: boolean; command?: boolean } = {},
  db: D1DatabaseLike = voidD1(true),
): Promise<Array<string>> {
  let ids: Array<string>;
  try {
    ids = await expireKeysForNewSecret(db, CLI_ACTOR);
  } catch (error) {
    if (options.again) {
      say(
        `warn could not check ${targetDb()} for keys the old secret made meanwhile (${errorText(error)}). If OAuth token requests answer 500 "Failed to decrypt private key", run ${targetCmd(EXPIRE_KEYS_COMMAND)}`,
      );
      return [];
    }
    const why = options.command
      ? "Fix D1 access (CLOUDFLARE_API_TOKEN needs D1 edit) and run this again."
      : `Nothing changed: no new BETTER_AUTH_SECRET was made. A new secret can't decrypt the current keys, so every OAuth token request in every app would fail. Fix D1 access (CLOUDFLARE_API_TOKEN needs D1 edit) and run this again, or ${cliVault().undo(["BETTER_AUTH_SECRET"])} and run ${targetCmd(CORE_SYNC_COMMAND)}.`;
    stop(`Could not expire the signing keys in ${targetDb()}: ${errorText(error)}\n${why}`);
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
        ? `ok   expired ${keyCount(ids.length)} in ${targetDb()}: the next token gets a new key; /jwks keeps the old public ${ids.length === 1 ? "key" : "keys"} ${JWKS_GRACE_DAYS} days`
        : `ok   no live signing key in ${targetDb()} (the first token makes one)`,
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
      `ok   expired ${keyCount(ids.length)} in this checkout's local dev database (bun run dev signs with ${cliVault().name}'s secret too)`,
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
  const host = cliTarget().host;
  if (!isDeployedTarget()) {
    stop(
      `Without --local this expires the keys in ${targetDb()}, but REMY_ID_URL points at ${remyIdOrigin()}. Add --local for this checkout's dev database, or unset REMY_ID_URL.`,
    );
  }
  say(`\nExpire every signing key (${host}, ${targetDb()})`);
  say("     The next token gets a new key under the current BETTER_AUTH_SECRET. Sessions, OAuth");
  say(
    `     clients and app tokens don't change; /jwks keeps the old public keys ${JWKS_GRACE_DAYS} days.`,
  );
  if (!options.yes) {
    const answer = await readLine(
      `     Type the ${cliTarget().name} host (${host}) to confirm: `,
      false,
      "--yes",
    );
    if (answer !== host) {
      stop("Cancelled: nothing changed.");
    }
  }
  await expireTargetKeys({ command: true });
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
  const target = cliTarget();
  const vaultFolder = cliSite().vaultFolder;
  if (!isDeployedTarget()) {
    stop(
      `${item.label} live in the ${target.name} Worker's secrets and ${cliVault().name}; a local dev server reads the same values. Unset REMY_ID_URL to remove them from ${target.name}.`,
    );
  }
  const origin = remyIdOrigin();
  const listed = await workerSecretsOrGone();
  const before = "names" in listed ? listed.names : "";
  const fromProfile = profileWorkerValues();
  const names = [...CORE_SECRET_NAMES, ...fromProfile];
  const present = names.filter((name) => onWorker(before, name));

  say(`\nRemove ${item.label} (${origin})`);
  say(`     Deletes ${names.join(", ")} from the ${target.worker} Worker. Until they are back the`);
  say("     Worker refuses every request (HTTP 500): nobody can sign in, the admin pages, MCP and");
  say("     this CLI's signed door are down, and every browser session stops working.");
  if (options.keepVault) {
    say(
      `     --keep-vault: ${cliVault().name} keeps both values; \`${targetCmd(CORE_SYNC_COMMAND)}\` restores them`,
    );
    say("     unchanged, so sessions, signing keys and OAuth tokens keep working afterwards.");
  } else {
    say(
      `     The copies in ${cliVault().place} go to ${cliVault().removedTo}. \`${targetCmd(CORE_SETUP_COMMAND)}\` then makes a NEW`,
    );
    say("     BETTER_AUTH_SECRET and asks for ADMIN_EMAILS. A new secret means:");
    for (const effect of NEW_SECRET_EFFECTS) {
      sayBullet(effect);
    }
    say("     For a quick teardown test, add --keep-vault instead.");
  }
  if (fromProfile.length > 0) {
    say(
      `     ${fromProfile.join(", ")} come from fnox.toml's ${target.fnoxProfile} profile, not ${cliVault().name}.`,
    );
  }
  if (viaCloudflareApi()) {
    // The release's deploy (cli/bundle-deploy.ts) keeps the Worker's secrets and makes none.
    say(
      `     Until it is set up again the Worker refuses requests; \`${targetCmd("bun run setup")}\` keeps it that way.`,
    );
  } else {
    say(
      `     Don't run \`${targetCmd("bun run deploy")}\` before restoring: Void's deploy creates a random`,
    );
    say(
      `     BETTER_AUTH_SECRET when the Worker has none (${cliVault().name}'s would no longer match).`,
    );
  }
  if ("gone" in listed) {
    say(`--   ${listed.gone}`);
  } else if (present.length === 0) {
    say("--   neither is on the Worker right now");
  }
  if (!options.yes) {
    const answer = await readLine(
      `     Type the ${target.name} host (${target.host}) to confirm: `,
      false,
      "--yes",
    );
    if (answer !== target.host) {
      stop("Cancelled: nothing removed.");
    }
  }

  // Profile values, then ADMIN_EMAILS: if the last delete fails, users can still sign in (only
  // admins can't).
  if ("names" in listed) {
    for (const name of [...fromProfile, ...[...CORE_SECRET_NAMES].reverse()]) {
      await deleteSecret(name);
    }
  }
  if (!options.keepVault) {
    await removeFromVault(CORE_SECRET_NAMES, vaultFolder);
  }

  // Prove it fails closed: the live Worker must stop serving (5xx), not run with a default secret.
  const down =
    "gone" in listed
      ? { ok: false, status: null, gone: true }
      : { ...(await waitForHealth((status) => status !== null && status >= 500)), gone: false };
  if (down.gone) {
    // Nothing serves there: nothing to prove.
  } else if (down.ok) {
    say(
      `ok   live ${origin}: refuses requests (HTTP ${down.status}) without BETTER_AUTH_SECRET: fails closed`,
    );
  } else {
    say(
      `warn live ${origin}/health still answers HTTP ${down.status ?? "?"}; check again with: ${targetCmd("bun run doctor")}`,
    );
  }

  say(
    `\nTo set it up again: ${targetCmd(options.keepVault ? CORE_SYNC_COMMAND : CORE_SETUP_COMMAND)}`,
  );
  if (!options.keepVault) {
    say(`     (or ${cliVault().undo(CORE_SECRET_NAMES)}, then ${targetCmd(CORE_SYNC_COMMAND)})`);
  }
}
