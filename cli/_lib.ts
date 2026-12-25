// Shared CLI helpers for remy-id operational scripts (the secrets store + Void secrets + the
// terminal). Single source of truth so setup-google.ts, setup-secrets.ts, setup-turnstile.ts, and
// register-client.ts don't duplicate subprocess, store, or prompt code.
//
// The target (production or staging) comes from REMY_ID_TARGET, which the target runner
// (cli/target.ts, `bun run <script> -- --target staging`) sets with the target's secrets: its host,
// vault place and Worker come from src/lib/deploy-targets.ts through cliSite(), never written here.
// `void secret …` reaches the same Worker: void.config.ts reads REMY_ID_TARGET.
//
// The secrets store is the one the runner read (REMY_ID_VAULT; cli/secret-store.ts): the env store
// (the target's 0600 file beside the instance file), NodeWarden through `mise run vault:*`, or
// Sigillo through its API with the token in this Mac's keychain (cli/sigillo.ts). vaultSet and
// vaultRemove store and remove in that one, and cliVault() names it in messages.
//
// The same code runs from the checkout and as the remy-id binary (cli/runtime.ts): say() and stop()
// write every `bun run …` command the way the person runs this CLI (`remy-id …` from the binary),
// Void runs only from a checkout (voidRun), and a question with no terminal to answer it stops at
// once, naming the flag that answers it up front (readLine). Questions, links, the clipboard and
// stopping a hung child work on any OS (cli/terminal.ts).
import { ACCESS_VAULT_NAMES, SERVICE_TOKEN_HEADERS } from "../src/lib/admin-access";
import { deployTarget, targetCommand } from "../src/lib/deploy-targets";
import type { DeployTarget } from "../src/lib/deploy-targets";
import { createRpcClient } from "../src/lib/rpc-client";
import { cliClientId, remyIdSite } from "../src/lib/setup-spec";
import type { RemyIdSite } from "../src/lib/setup-spec";
import { join } from "node:path";
import { INSTANCE_FILE } from "../src/lib/instance";
import { cloudflareApi } from "./cloudflare-api";
import { envStoreFiles, shownPath } from "./env-store";
import { freshAccessToken, readSignIn, signInFile } from "./sign-in-store";
import type { EnvStoreFiles } from "./env-store";
import { instanceFilePath, instanceHome } from "./instance-file";
import { macKeychain } from "./keychain";
import { envStore, fnoxStore, sigilloStore } from "./secret-store";
import type { RemoveResult, SecretStore } from "./secret-store";
import { sigilloClient, sigilloToken, tokenHint } from "./sigillo";
import type { SigilloClient } from "./sigillo";
import { deleteWorkerSecret, putWorkerSecret } from "./cloudflare-deploy";
import {
  BUNDLE_ENV,
  checkoutProblem,
  checkoutRoot,
  cliCommand,
  interactive,
  unattendedProblem,
  viaCloudflareApi,
} from "./runtime";
import {
  PromptCancelledError,
  ask,
  clipboardCommand,
  openerCommand,
  treeKillPlan,
} from "./terminal";
import { vaultKind, vaultWords } from "./vault-words";
import type { VaultWords } from "./vault-words";

/**
 * The checkout's folder (the binary's too, when it runs inside one), else the working directory:
 * where subprocesses run. Steps that need the checkout itself ask requireCheckout().
 */
export const repoRoot = checkoutRoot() ?? process.cwd();

/** Where progress lines go: stdout, or stderr when stdout carries a JSON result (`--json`). */
let humanFd: 1 | 2 = 1;
/** When set, stop() throws CliStop instead of exiting, so a caller can undo what it started. */
let stopThrows = false;

/** Thrown by stop() once a caller opted in with throwOnStop(). */
export class CliStop extends Error {}

/** Sends say()/stop() output and vault tool output to stderr, keeping stdout for a JSON result. */
export function humanOutputToStderr() {
  humanFd = 2;
}

/** The fd progress lines go to (1 or 2), for child processes that should print alongside them. */
export function humanOutputFd(): 1 | 2 {
  return humanFd;
}

/**
 * Makes stop() throw CliStop instead of exiting the process. For the setup selftest: when a step
 * fails, it must still put the item back before it exits.
 */
export function throwOnStop() {
  stopThrows = true;
}

function writeHuman(text: string) {
  (humanFd === 2 ? process.stderr : process.stdout).write(text);
}

export function stop(message: string): never {
  const text = cliCommand(message);
  if (stopThrows) {
    throw new CliStop(text);
  }
  writeHuman(`\n${text}\n`);
  process.exit(1);
  // Unreachable under Bun; there for programs that also load the Worker's types (tests), whose
  // `process.exit` doesn't return `never`.
  throw new CliStop(text);
}

export function say(message: string): void {
  writeHuman(`${cliCommand(message)}\n`);
}

export function run(cmd: Array<string>, options?: { cwd?: string; input?: string }) {
  const done = Bun.spawnSync(cmd, {
    cwd: options?.cwd ?? repoRoot,
    env: process.env,
    stdin: options?.input === undefined ? "ignore" : new TextEncoder().encode(options.input),
  });
  return {
    ok: done.exitCode === 0,
    out: done.stdout.toString(),
    err: done.stderr.toString(),
  };
}

/** The target this command runs on (REMY_ID_TARGET from the target runner; unset = the default one). */
export function cliTarget(): DeployTarget {
  try {
    return deployTarget(process.env.REMY_ID_TARGET);
  } catch (error) {
    stop(error instanceof Error ? error.message : String(error));
  }
}

/** The target's facts: origins, issuer, MCP URLs, NodeWarden folder, provider-side names. */
export function cliSite(): RemyIdSite {
  return remyIdSite(cliTarget());
}

/**
 * A `bun run` command as the person types it for this target (`-- --target staging` on staging),
 * and as `remy-id …` from the binary.
 */
export function targetCmd(command: string): string {
  return cliCommand(targetCommand(command, cliTarget()));
}

/**
 * The walk on this target, always naming it, the default one too (a walk starts only on a named
 * target, cli/setup.ts): `bun run setup -- --target <name>`.
 */
export function walkCmd(): string {
  // Under `remy-id self-host` (its bundle chosen) the walk is self-host's.
  const walk = process.env[BUNDLE_ENV]?.trim() ? "self-host" : "setup";
  return cliCommand(`bun run ${walk} -- --target ${cliTarget().name}`);
}

/**
 * The checkout, for a step that runs Void from source (`what` names it); stops with what to do when
 * the binary runs outside one, or when Bun is missing.
 */
export function requireCheckout(what: string): string {
  const root = checkoutRoot();
  if (!root) {
    stop(checkoutProblem(what));
  }
  // Void reads the checkout's instance file: it must be the one this command runs as.
  const own = join(root, INSTANCE_FILE);
  if (instanceFilePath() !== own) {
    stop(
      `${what} runs Void from the checkout at ${root}, which reads ${own}, not the instance file this command uses (${instanceFilePath()}). Run it in that checkout without --instance, or from the checkout of the instance you mean.`,
    );
  }
  if (!Bun.which("bunx")) {
    stop(`${what} runs Void with Bun, and Bun is not installed here (https://bun.sh).`);
  }
  return root;
}

/** `void <args>` in the checkout (Void reads void.config.ts there), stopping without one. */
export function voidRun(
  args: ReadonlyArray<string>,
  options?: { input?: string; what?: string },
): ReturnType<typeof run> {
  const cwd = requireCheckout(options?.what ?? `\`void ${args.slice(0, 2).join(" ")}\``);
  return run(["bunx", "void", ...args], {
    cwd,
    ...(options?.input === undefined ? null : { input: options.input }),
  });
}

/** "staging (<its host>)": which Remy ID a message is about. */
export function targetLabel(): string {
  const target = cliTarget();
  return `${target.name} (${target.host})`;
}

/**
 * The target Worker's secret names, or why they can't be read (no Worker yet). From a checkout,
 * `void secret list`; outside one (the remy-id binary) or under `remy-id self-host`, Cloudflare's
 * API with the target's token.
 */
export async function tryWorkerSecretNames(): Promise<{ names: string } | { error: string }> {
  if (viaCloudflareApi()) {
    const api = cloudflareApi();
    if (!api) {
      return {
        error:
          "CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing: can't ask Cloudflare for the Worker's secret names",
      };
    }
    const worker = cliTarget().worker;
    const res = await api
      .request(
        "GET",
        `/accounts/${encodeURIComponent(api.account)}/workers/scripts/${encodeURIComponent(worker)}/secrets`,
      )
      .catch((error: unknown) => ({
        ok: false,
        status: 0,
        result: null,
        errors: error instanceof Error ? error.message : String(error),
        totalPages: null,
      }));
    if (!res.ok || !Array.isArray(res.result)) {
      return {
        error: `Cloudflare answered ${res.status ? `HTTP ${res.status}` : "nothing"} reading the ${worker} Worker's secret names${res.errors ? `: ${res.errors}` : ""}`,
      };
    }
    const rows: Array<unknown> = res.result;
    return {
      names: rows
        .flatMap((row) =>
          typeof row === "object" && row !== null && "name" in row && typeof row.name === "string"
            ? [row.name]
            : [],
        )
        .join("\n"),
    };
  }
  const listed = voidRun(["secret", "list"], {
    what: "Reading the Worker's secret names (`void secret list`)",
  });
  return listed.ok ? { names: listed.out } : { error: `${listed.err.trim()}${listed.out.trim()}` };
}

export async function workerSecretNames(): Promise<string> {
  const listed = await tryWorkerSecretNames();
  if ("error" in listed) {
    stop(`void secret list failed:\n${listed.error}`);
  }
  return listed.names;
}

/**
 * Kills a process and its children (a hung `mise run` / `bunx void` leaves grandchildren): the
 * whole tree with `taskkill /T` on Windows, children found with `pgrep -P` where it is installed,
 * else the process alone (cli/terminal.ts treeKillPlan).
 */
export function killTree(pid: number) {
  const plan = treeKillPlan(process.platform, (tool) => Bun.which(tool) !== null);
  if (plan === "taskkill") {
    Bun.spawnSync(["taskkill", "/pid", String(pid), "/T", "/F"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    return;
  }
  if (plan === "pgrep") {
    const children = Bun.spawnSync(["pgrep", "-P", String(pid)]).stdout.toString();
    for (const child of children.split("\n").filter(Boolean)) {
      killTree(Number(child));
    }
  }
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
}

/** The env store's files for this command's target, beside the instance file. */
export function cliEnvFiles(): EnvStoreFiles {
  return envStoreFiles(instanceHome() ?? process.cwd(), cliTarget().name);
}

/** The store the runner read for this command, in words (cli/vault-words.ts). */
export function cliVault(): VaultWords {
  const files = cliEnvFiles();
  return vaultWords(vaultKind(process.env), cliTarget(), {
    values: shownPath(files.values),
    removed: shownPath(files.removed),
  });
}

let sigillo: SigilloClient | null = null;

/** The client for the target's environment in Sigillo, with the remy-id token from the keychain. */
function targetSigillo(): SigilloClient {
  const target = cliTarget();
  if (!sigillo) {
    const token = sigilloToken(macKeychain, target.secrets.project);
    if (!token) {
      stop(
        `The runner read Sigillo, but the keychain has no ${target.secrets.project} token now. Store it with: ${tokenHint(target.secrets.project)}`,
      );
    }
    sigillo = sigilloClient(target.secrets, token);
  }
  return sigillo;
}

let store: SecretStore | null = null;

/**
 * The secrets store the runner read for this command (cli/secret-store.ts), with this process's
 * effects: the env store's files, NodeWarden's tasks, or Sigillo with the keychain's token.
 */
export function cliStore(): SecretStore {
  if (store) {
    return store;
  }
  const kind = cliVault().kind;
  const target = cliTarget();
  if (kind === "env") {
    const files = cliEnvFiles();
    store = envStore({
      target,
      files,
      shown: shownPath(files.values),
      say,
      stop,
      processEnv: process.env,
    });
  } else if (kind === "sigillo") {
    store = sigilloStore({
      target,
      client: targetSigillo,
      keychain: macKeychain,
      place: cliVault().place,
      say,
      stop,
      processEnv: process.env,
    });
  } else {
    store = fnoxStore({
      cwd: repoRoot,
      env: process.env,
      stdout: () => (humanFd === 2 ? 2 : "inherit"),
      spawn: (cmd, options) => {
        const proc = Bun.spawn(cmd, options);
        return {
          pid: proc.pid,
          exited: proc.exited,
          ...(options.stderr === "pipe" ? { stderr: new Response(proc.stderr).text() } : null),
        };
      },
      killTree,
      diagnosis: vaultDiagnosis,
      say,
      stop,
      ownFolder: cliSite().vaultFolder,
      processEnv: process.env,
    });
  }
  return store;
}

/** Stores one value in the target's secrets store (the single doorway; cli/secret-store.ts). */
export async function vaultSet(name: string, value: string, folder = cliSite().vaultFolder) {
  await cliStore().set(name, value, folder);
}

/**
 * Why a vault call hung: NodeWarden locked on this Mac, or its server not answering (its API once
 * wedged while /alive still said 200). Names no secrets. The fnox store's only.
 */
export async function vaultDiagnosis(): Promise<string> {
  const status = run(["mise", "run", "vault:status"]);
  const text = `${status.out}\n${status.err}`;
  if (/state:\s*locked/i.test(text)) {
    return "NodeWarden is locked on this Mac: mise run vault:unlock";
  }
  const server = text.match(/server:\s*(https?:\/\/\S+)/)?.[1];
  if (!server) {
    return "Check NodeWarden with: mise run vault:status";
  }
  try {
    const res = await fetch(`${server.replace(/\/$/, "")}/api/config`, {
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok
      ? `NodeWarden (${server}) answers and is unlocked; try again, or run: mise run vault:status`
      : `NodeWarden's API (${server}/api/config) answers HTTP ${res.status}: check the server (mise run verify in the nodewarden repo).`;
  } catch {
    return `NodeWarden's API (${server}/api/config) is not answering: check the server (mise run verify in the nodewarden repo).`;
  }
}

/**
 * Removes one item from the target's secrets store, so it can be put back: the env store keeps it
 * in the target's removed-values file, NodeWarden moves it to its Trash with the vault's own
 * `vault:remove` task, and Sigillo (which keeps no old value a token can read) has its value kept
 * in this Mac's keychain first (`bun run secrets:restore` puts the env store's and Sigillo's back).
 * "absent" when it isn't there; "unavailable" when this Mac's NodeWarden tooling has no remove task.
 */
export async function vaultRemove(
  name: string,
  folder = cliSite().vaultFolder,
): Promise<RemoveResult> {
  return cliStore().remove(name, folder);
}

/**
 * Removes these items from the target's vault, saying what happened to each (vaultRemove). Returns
 * the names it removed, for a message on how to get them back (cliVault().undo).
 */
export async function removeFromVault(
  names: ReadonlyArray<string>,
  folder = cliSite().vaultFolder,
): Promise<Array<string>> {
  const vault = cliVault();
  const removed: Array<string> = [];
  for (const name of names) {
    const result = await vaultRemove(name, folder);
    if (result === "removed") {
      removed.push(name);
    } else if (result === "absent") {
      say(`--   ${name} was not in ${vault.name}`);
    } else {
      say(
        `warn this Mac's vault tooling has no vault:remove task yet: remove ${name} from NodeWarden (${folder}) in the web vault`,
      );
    }
  }
  if (removed.length > 0) {
    say(`ok   ${removed.join(", ")} removed from ${vault.place}; kept in ${vault.removedTo}`);
  }
  return removed;
}

/** The flag that shows a newly made BETTER_AUTH_SECRET once, in a terminal (handOverAuthSecret). */
export const SHOW_SECRET_FLAG = "--show-secret";

/**
 * After a new BETTER_AUTH_SECRET is stored: with the env store it is the one value the person must
 * keep (the Worker's copy can't be read back, and the vaults that keep ours aren't there), so say
 * so plainly and where it is. `show` (SHOW_SECRET_FLAG) prints it once, only when both stdin and
 * stdout are a terminal: never into a log, a pipe or an unattended run.
 */
export function handOverAuthSecret(secret: string, show: boolean) {
  const vault = cliVault();
  if (vault.kind !== "env") {
    return;
  }
  say(
    `\n!!   BETTER_AUTH_SECRET is the one value to keep safe. It signs every session and token, and Cloudflare can't give it back. It is in ${vault.place}, readable by you only: copy it into your password manager, or back that file up.`,
  );
  if (!show) {
    say(`     To see it here once, run this again in a terminal with ${SHOW_SECRET_FLAG}.`);
    return;
  }
  if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
    say(
      `     ${SHOW_SECRET_FLAG} shows it only in a terminal, and this run's output is not one: it stays in the file.`,
    );
    return;
  }
  process.stdout.write(`     BETTER_AUTH_SECRET=${secret}\n`);
}

/** The Cloudflare API for a Worker step outside a checkout, or a stop naming what is missing. */
function workerApi(what: string) {
  const api = cloudflareApi();
  if (!api) {
    stop(`${what} needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (from the secrets store).`);
  }
  return api;
}

/**
 * Deletes one Worker secret; false when it wasn't set. `void secret delete` from a checkout,
 * Cloudflare's API outside one (cli/cloudflare-deploy.ts).
 */
export async function deleteSecret(name: string): Promise<boolean> {
  if (viaCloudflareApi()) {
    const gone = await deleteWorkerSecret(
      workerApi(`Deleting ${name}`),
      cliTarget().worker,
      name,
    ).catch((error: unknown) =>
      stop(
        `Deleting ${name} from the Worker failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    say(gone ? `ok   ${name} deleted from the Worker` : `--   ${name} was not on the Worker`);
    return gone;
  }
  const done = voidRun(["secret", "delete", name]);
  if (done.ok) {
    say(`ok   ${name} deleted from the Worker`);
    return true;
  }
  if (/not found|does not exist|no such/i.test(`${done.err}${done.out}`)) {
    say(`--   ${name} was not on the Worker`);
    return false;
  }
  stop(`void secret delete ${name} failed:\n${done.err.trim()}${done.out.trim()}`);
}

/** Remy ID origin the CLI talks to: REMY_ID_URL (a local dev server), else the target's own. */
export function remyIdOrigin(): string {
  return (process.env.REMY_ID_URL?.trim() || cliSite().origin).replace(/\/$/, "");
}

/**
 * True when the CLI talks to the deployed target itself (production or staging), not a local dev
 * server. Worker secrets (`void secret`) and NodeWarden belong to the target, so commands aimed at
 * a local dev server (or at another target's URL) must leave them alone.
 */
export function isDeployedTarget(origin = remyIdOrigin()): boolean {
  return (cliSite().origins as ReadonlyArray<string>).includes(origin);
}

/**
 * The target's Cloudflare Access service token as request headers (`bun run setup access` keeps it
 * in the vault as CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET), so the CLIs pass Access once it
 * is in front of the staff procedures. Sent only to the target's own origins; {} without it (Access
 * not set up yet, `bun run smoke` without the vault, a local dev server).
 */
export function accessHeaders(origin = remyIdOrigin()): Record<string, string> {
  const [idName, secretName] = ACCESS_VAULT_NAMES;
  const id = process.env[idName]?.trim();
  const secret = process.env[secretName]?.trim();
  return id && secret && isDeployedTarget(origin)
    ? { [SERVICE_TOKEN_HEADERS.id]: id, [SERVICE_TOKEN_HEADERS.secret]: secret }
    : {};
}

/** Typed oRPC client without a signature (anyone's view), with the service token when there is one. */
export function targetRpc(origin = remyIdOrigin()) {
  return createRpcClient(origin, { headers: accessHeaders(origin) });
}

/** The command to sign in to the command line as yourself (cli/admin.ts). */
export const LOGIN_COMMAND = "bun run admin login";

/** This run's sign-in file: `.remy-id/<target>.sign-in.json` beside the instance file. */
export function cliSignInFile(): string {
  return signInFile(instanceHome() ?? process.cwd(), cliTarget().name);
}

/**
 * Who adminRpc() acts as on `origin`: the person signed in with `bun run admin login` (their own
 * access token, so they act as themselves with their own staff scopes and the audit names them),
 * else the signed master secret (BETTER_AUTH_SECRET; automation: the walk and setup steps before
 * the command line's client exists or anyone can sign in, CI), else nobody.
 */
export function adminAuth(
  origin = remyIdOrigin(),
): { kind: "person"; email: string } | { kind: "signed" } | { kind: "none" } {
  const signIn = readSignIn(cliSignInFile(), origin);
  if (signIn && signIn.clientId === cliClientId(cliTarget())) {
    return { kind: "person", email: signIn.email };
  }
  return process.env.BETTER_AUTH_SECRET?.trim() ? { kind: "signed" } : { kind: "none" };
}

/**
 * Typed admin oRPC client for CLI commands: the same procedures the Web and MCP call, as whoever
 * adminAuth() names, with the target's Access service token when the store has it. A person's
 * access token is refreshed shortly before it expires, and once more if Remy ID refuses it.
 */
export function adminRpc(origin = remyIdOrigin()) {
  const auth = adminAuth(origin);
  const headers = accessHeaders(origin);
  if (auth.kind === "person") {
    const file = cliSignInFile();
    return createRpcClient(origin, {
      headers,
      bearer: async (refresh) => {
        const fresh = await freshAccessToken(file, origin, fetch, { force: refresh });
        if (!fresh.ok) {
          stop(
            `Your command-line sign-in to ${origin} as ${auth.email} has ended (${fresh.message}). Sign in again with: ${targetCmd(LOGIN_COMMAND)}`,
          );
        }
        return fresh.accessToken;
      },
    });
  }
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  if (!secret) {
    stop(
      `Not signed in to ${origin}. Sign in as yourself with ${targetCmd(LOGIN_COMMAND)}, or run this through the target runner with BETTER_AUTH_SECRET in the target's secrets store (automation).`,
    );
  }
  return createRpcClient(origin, { signWith: secret, headers });
}

/**
 * Puts one secret on the target's Worker (never printed): `void secret put` from a checkout,
 * Cloudflare's API outside one (cli/cloudflare-deploy.ts).
 */
export async function putSecret(name: string, value: string): Promise<void> {
  if (viaCloudflareApi()) {
    await putWorkerSecret(workerApi(`Putting ${name}`), cliTarget().worker, name, value).catch(
      (error: unknown) =>
        stop(
          `Putting ${name} on the Worker failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
    );
    say(`ok   ${name} synced to the Worker`);
    return;
  }
  const put = voidRun(["secret", "put", name], { input: value });
  if (!put.ok) {
    stop(`void secret put ${name} failed:\n${put.err.trim()}${put.out.trim()}`);
  }
  say(`ok   ${name} synced to the Worker`);
}

/**
 * Stops at once when there is no terminal to answer `question` in, naming `flag` (the flag that
 * answers it up front, if one does): an unattended run never waits on a question.
 */
export function requireAnswerable(question: string, flag?: string) {
  if (!interactive()) {
    stop(unattendedProblem(question, flag));
  }
}

/**
 * Asks in the terminal (node:readline, any OS; `hidden` keeps a secret off the screen where the
 * terminal allows, cli/terminal.ts). Without one (stdin is not a terminal: CI, an agent, a pipe) it
 * stops at once with `flag`, the flag that answers this question up front, instead of waiting.
 */
export async function readLine(label: string, hidden = false, flag?: string): Promise<string> {
  requireAnswerable(label, flag);
  try {
    return await ask(label, { hidden });
  } catch (error) {
    if (error instanceof PromptCancelledError) {
      stop("Cancelled.");
    }
    throw error;
  }
}

/** Puts a value on the clipboard where macOS's pbcopy is there, else prints it to copy by hand. */
export function copyValue(value: string, label: string) {
  const clipboard = clipboardCommand(process.platform);
  if (clipboard && run(clipboard, { input: value }).ok) {
    say(`     [COPIED] ${label}: ${value}  -> press Cmd+V to paste`);
    return;
  }
  say(`     [COPY]   ${label}: ${value}`);
}

/**
 * Opens a wizard link with the platform's opener (cli/terminal.ts openerCommand): `open` on macOS,
 * where REMY_ID_BROWSER picks the app (e.g. "Google Chrome", where the Google Cloud / Apple
 * Developer sign-ins live); `xdg-open` on Linux; `start` on Windows. REMY_ID_BROWSER=none only
 * prints the link (agents driving the CLI use their own browser), as does a platform with no opener.
 */
export function openUrl(url: string, label: string) {
  const browser = process.env.REMY_ID_BROWSER?.trim();
  const command = openerCommand(url, process.platform, browser, (tool) => Bun.which(tool) !== null);
  if (command && run(command).ok) {
    const app = process.platform === "darwin" && browser ? ` (in ${browser})` : "";
    say(`     [OPENED] ${label}: ${url}${app}`);
    return;
  }
  say(`     [OPEN]   ${label}: ${url}`);
}

export async function waitEnter(
  message = "     Press Enter when ready for the next step... ",
  flag?: string,
) {
  await readLine(message, false, flag);
}
