// Shared CLI helpers for remy-id operational scripts (NodeWarden + Void secrets + macOS UX).
// Single source of truth so setup-google.ts, setup-secrets.ts, setup-turnstile.ts, and
// register-client.ts don't duplicate subprocess, vault, or prompt code.
import { resolve } from "node:path";
import { REMY_ID_VAULT_FOLDER } from "../src/lib/setup-spec";

export const repoRoot = resolve(import.meta.dir, "..");

export function stop(message: string): never {
  process.stdout.write(`\n${message}\n`);
  process.exit(1);
}

export function say(message: string): void {
  process.stdout.write(`${message}\n`);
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

export function workerSecretNames(cwd = repoRoot): string {
  const listed = run(["bunx", "void", "secret", "list"], { cwd });
  if (!listed.ok) {
    stop(`void secret list failed:\n${listed.err.trim()}${listed.out.trim()}`);
  }
  return listed.out;
}

function killTree(pid: number) {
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

export async function vaultSet(name: string, value: string, folder = REMY_ID_VAULT_FOLDER) {
  say(`...  storing ${name} in NodeWarden (${folder})`);
  const cleanEnv = { ...process.env, VAULT_VALUE: value, FNOX_NON_INTERACTIVE: "1" };
  const proc = Bun.spawn(["mise", "run", "vault:set", name, "--folder", folder], {
    cwd: repoRoot,
    env: cleanEnv,
    stdin: "inherit",
    stdout: "inherit",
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
    stop(
      `mise run vault:set ${name} timed out after 60s. Check NodeWarden is unlocked with: mise run vault:unlock`,
    );
  }
  if (code !== 0) {
    stop(`mise run vault:set ${name} failed (exit ${code}).`);
  }
}

export function putSecret(name: string, value: string, cwd = repoRoot) {
  const put = run(["bunx", "void", "secret", "put", name], { cwd, input: value });
  if (!put.ok) {
    stop(`void secret put ${name} failed:\n${put.err.trim()}${put.out.trim()}`);
  }
  say(`ok   ${name} synced to the Worker`);
}

export function readLine(label: string, hidden = false): string {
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

export function openUrl(url: string, label: string) {
  if (process.platform === "darwin" && run(["open", url]).ok) {
    say(`     [OPENED] ${label}: ${url}`);
    return;
  }
  say(`     [OPEN]   ${label}: ${url}`);
}

export function waitEnter(message = "     Press Enter when ready for the next step... ") {
  readLine(message, false);
}
