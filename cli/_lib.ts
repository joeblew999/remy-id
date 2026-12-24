// Shared CLI helpers for remy-id operational scripts (the vault + Void secrets + macOS UX).
// Single source of truth so setup-google.ts, setup-secrets.ts, setup-turnstile.ts, and
// register-client.ts don't duplicate subprocess, vault, or prompt code.
//
// The target (production or staging) comes from REMY_ID_TARGET, which the target runner
// (cli/target.ts, `bun run <script> -- --target staging`) sets with the target's secrets: its host,
// vault place and Worker come from src/lib/deploy-targets.ts through cliSite(), never written here.
// `void secret …` reaches the same Worker: void.config.ts reads REMY_ID_TARGET.
//
// The vault is the one the runner read (REMY_ID_VAULT): NodeWarden through `mise run vault:*`, or
// Sigillo through its API with the token in this Mac's keychain (cli/sigillo.ts). vaultSet and
// vaultRemove store and remove in that one, and cliVault() names it in messages.
//
// The same code runs from the checkout and as the remy-id binary (cli/runtime.ts): say() and stop()
// write every `bun run …` command the way the person runs this CLI (`remy-id …` from the binary),
// Void runs only from a checkout (voidRun), and a question with no terminal to answer it stops at
// once, naming the flag that answers it up front (readLine).
import { ACCESS_VAULT_NAMES, SERVICE_TOKEN_HEADERS } from "../src/lib/admin-access";
import { deployTarget, targetCommand } from "../src/lib/deploy-targets";
import type { DeployTarget } from "../src/lib/deploy-targets";
import { createRpcClient } from "../src/lib/rpc-client";
import { remyIdSite } from "../src/lib/setup-spec";
import type { RemyIdSite } from "../src/lib/setup-spec";
import { macKeychain } from "./keychain";
import { removeSecret, sigilloClient, sigilloToken, tokenHint } from "./sigillo";
import type { SigilloClient } from "./sigillo";
import {
  checkoutProblem,
  checkoutRoot,
  cliCommand,
  interactive,
  unattendedProblem,
} from "./runtime";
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
  return cliCommand(`bun run setup -- --target ${cliTarget().name}`);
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

/** The target Worker's secret names, or null when `void secret list` fails (no Worker yet). */
export function tryWorkerSecretNames(): { names: string } | { error: string } {
  const listed = voidRun(["secret", "list"], {
    what: "Reading the Worker's secret names (`void secret list`)",
  });
  return listed.ok ? { names: listed.out } : { error: `${listed.err.trim()}${listed.out.trim()}` };
}

export function workerSecretNames(): string {
  const listed = tryWorkerSecretNames();
  if ("error" in listed) {
    stop(`void secret list failed:\n${listed.error}`);
  }
  return listed.names;
}

/** Kills a process and its children (a hung `mise run` / `bunx void` leaves grandchildren). */
export function killTree(pid: number) {
  const children = Bun.spawnSync(["pgrep", "-P", String(pid)]).stdout.toString();
  for (const child of children.split("\n").filter(Boolean)) {
    killTree(Number(child));
  }
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
}

/** The vault the runner read for this command, in words (cli/vault-words.ts). */
export function cliVault(): VaultWords {
  return vaultWords(vaultKind(process.env), cliTarget());
}

let sigillo: SigilloClient | null = null;

/** The client for the target's environment in Sigillo, with the remy-id token from the keychain. */
function targetSigillo(folder: string): SigilloClient {
  const target = cliTarget();
  if (folder !== target.vaultFolder) {
    stop(
      `Sigillo holds only ${target.name}'s own secrets for this command, not NodeWarden's ${folder}.`,
    );
  }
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

/** Runs a Sigillo call, stopping with its words when it (or the keychain) fails. */
async function viaSigillo<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof Error) {
      stop(`Could not ${what}: ${error.message}`);
    }
    throw error;
  }
}

export async function vaultSet(name: string, value: string, folder = cliSite().vaultFolder) {
  if (cliVault().kind === "sigillo") {
    const client = targetSigillo(folder);
    say(`...  storing ${name} in ${cliVault().place}`);
    await viaSigillo(`store ${name}`, () => client.set({ [name]: value }));
    // Same reason as below: later steps in this run see the new value.
    process.env[name] = value;
    return;
  }
  say(`...  storing ${name} in NodeWarden (${folder})`);
  const cleanEnv = { ...process.env, VAULT_VALUE: value, FNOX_NON_INTERACTIVE: "1" };
  const proc = Bun.spawn(["mise", "run", "vault:set", name, "--folder", folder], {
    cwd: repoRoot,
    env: cleanEnv,
    stdin: "inherit",
    stdout: humanFd === 2 ? 2 : "inherit",
    stderr: "inherit",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc.pid);
  }, 60_000);
  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) {
    stop(`mise run vault:set ${name} timed out after 60s. ${await vaultDiagnosis()}`);
  }
  if (code !== 0) {
    stop(`mise run vault:set ${name} failed (exit ${code}).`);
  }
  // fnox filled process.env when this process started: keep it in step with NodeWarden, so later
  // steps in the same run (e.g. `bun run setup mcp` deciding whether to rotate) see the new value.
  if (folder === cliSite().vaultFolder) {
    process.env[name] = value;
  }
}

/**
 * Why a vault call hung: NodeWarden locked on this Mac, or its server not answering (its API once
 * wedged while /alive still said 200). Names no secrets.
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
 * Removes one item from the vault, so it can be put back: NodeWarden moves it to its Trash with the
 * vault's own `vault:remove` task; Sigillo keeps no old value a token can read, so its value goes to
 * this Mac's keychain first (cli/sigillo.ts removeSecret; `bun run secrets:restore` puts it back).
 * "absent" when it isn't there; "unavailable" when this Mac's NodeWarden tooling has no remove task.
 */
export async function vaultRemove(
  name: string,
  folder = cliSite().vaultFolder,
): Promise<"removed" | "absent" | "unavailable"> {
  if (cliVault().kind === "sigillo") {
    const client = targetSigillo(folder);
    say(`...  removing ${name} from ${cliVault().place}`);
    const result = await viaSigillo(`remove ${name}`, () =>
      removeSecret(client, macKeychain, name),
    );
    delete process.env[name];
    return result;
  }
  say(`...  removing ${name} from NodeWarden (${folder})`);
  const proc = Bun.spawn(["mise", "run", "vault:remove", name, "--folder", folder], {
    cwd: repoRoot,
    env: { ...process.env, FNOX_NON_INTERACTIVE: "1" },
    stdin: "ignore",
    stdout: humanFd === 2 ? 2 : "inherit",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc.pid);
  }, 60_000);
  const err = new Response(proc.stderr).text();
  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) {
    stop(`mise run vault:remove ${name} timed out after 60s. ${await vaultDiagnosis()}`);
  }
  if ((code === 0 || code === 3) && folder === cliSite().vaultFolder) {
    // Same reason as vaultSet: later steps in this run must not see the old value.
    delete process.env[name];
  }
  if (code === 3) {
    return "absent";
  }
  const errText = (await err).trim();
  if (code !== 0 && /no task|not found.*vault:remove|vault:remove.*not found/i.test(errText)) {
    return "unavailable";
  }
  if (code !== 0) {
    stop(`mise run vault:remove ${name} failed (exit ${code}):\n${errText}`);
  }
  return "removed";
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

/** Deletes one Worker secret; false when it wasn't set. */
export function deleteSecret(name: string): boolean {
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

/**
 * Typed admin oRPC client for CLI commands run through fnox: requests are signed with
 * BETTER_AUTH_SECRET (src/lib/admin-signature.ts), the same procedures the Web and MCP call, and
 * carry the target's Access service token when the vault has it.
 */
export function adminRpc(origin = remyIdOrigin()) {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  if (!secret) {
    stop(
      `BETTER_AUTH_SECRET is not in the environment: run this through the target runner (${cliCommand("bun run admin")} reads it from the target's vault).`,
    );
  }
  return createRpcClient(origin, { signWith: secret, headers: accessHeaders(origin) });
}

export function putSecret(name: string, value: string) {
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
 * Asks in the terminal. Without one (stdin is not a terminal: CI, an agent, a pipe) it stops at
 * once with `flag`, the flag that answers this question up front, instead of waiting.
 */
export function readLine(label: string, hidden = false, flag?: string): string {
  requireAnswerable(label, flag);
  const script = hidden
    ? `printf '%s' "$PROMPT" > /dev/tty; stty -echo < /dev/tty; IFS= read -r val < /dev/tty; stty echo < /dev/tty; printf '\\n' > /dev/tty; printf '%s' "$val"`
    : `printf '%s' "$PROMPT" > /dev/tty; IFS= read -r val < /dev/tty; printf '%s' "$val"`;
  const done = Bun.spawnSync(["sh", "-c", script], {
    env: { ...process.env, PROMPT: label },
    stdin: "inherit",
    stderr: "inherit",
  });
  if (done.exitCode !== 0) {
    stop("Cancelled.");
  }
  return done.stdout.toString().trim();
}

export function copyValue(value: string, label: string) {
  if (process.platform === "darwin" && run(["pbcopy"], { input: value }).ok) {
    say(`     [COPIED] ${label}: ${value}  -> press Cmd+V to paste`);
    return;
  }
  say(`     [COPY]   ${label}: ${value}`);
}

/**
 * Opens a wizard link. REMY_ID_BROWSER picks the browser: an app name such as "Google Chrome"
 * (where the Google Cloud / Apple Developer sign-ins live), "none" to only print the link (agents
 * driving the CLI use their own browser), or unset for the system default.
 */
export function openUrl(url: string, label: string) {
  const browser = process.env.REMY_ID_BROWSER?.trim();
  if (process.platform === "darwin" && browser?.toLowerCase() !== "none") {
    const command = browser ? ["open", "-a", browser, url] : ["open", url];
    if (run(command).ok) {
      say(`     [OPENED] ${label}: ${url}${browser ? ` (in ${browser})` : ""}`);
      return;
    }
  }
  say(`     [OPEN]   ${label}: ${url}`);
}

export function waitEnter(
  message = "     Press Enter when ready for the next step... ",
  flag?: string,
) {
  readLine(message, false, flag);
}
