// The person at the terminal, on any OS (plans/product.md stages 3 and 4): questions through
// node:readline (no `sh`, `stty` or /dev/tty), hidden input for secrets where the terminal can hide
// it, links opened with the platform's own opener, the clipboard only where macOS has pbcopy, and
// a hung child's whole process tree stopped without `pgrep` where there is none.
//
// The non-TTY rule stays (cli/runtime.ts): a question with no terminal to answer it fails at once,
// naming the flag that answers it up front; callers check that before they ask (cli/_lib.ts
// readLine). No instance, no target: `remy-id init` asks its questions here before there is one.
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

/** The person ended a question with Ctrl+C or Ctrl+D (end of input): nothing was answered. */
export class PromptCancelledError extends Error {}

/** Where questions are written: the terminal, never a stdout that carries JSON or goes to a file. */
function promptStream(): NodeJS.WriteStream {
  return process.stdout.isTTY ? process.stdout : process.stderr;
}

/** Whether this terminal can hide what is typed (raw mode, so the echo is ours to drop). */
export function canHideInput(): boolean {
  return process.stdin.isTTY === true && typeof process.stdin.setRawMode === "function";
}

/**
 * Asks one question in the terminal and resolves with the answer, trimmed. `hidden`: what is typed
 * is not echoed (a secret); where the terminal can't hide it, a note says so first. Rejects with
 * PromptCancelledError on Ctrl+C or end of input. Call only with a terminal on stdin (cli/_lib.ts
 * readLine checks, and stops naming the flag otherwise).
 */
export function ask(label: string, options: { hidden?: boolean } = {}): Promise<string> {
  const out = promptStream();
  const hidden = options.hidden === true;
  if (hidden && !canHideInput()) {
    out.write("     (This terminal can't hide what you type: make sure nobody can see it.)\n");
  }
  let muted = false;
  // readline echoes through this: once the question is written, a hidden answer's echo is dropped.
  const echo = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      if (!muted) {
        out.write(chunk);
      }
      done();
    },
  });
  const rl = createInterface({
    input: process.stdin,
    output: echo,
    terminal: process.stdin.isTTY === true,
  });
  return new Promise<string>((resolve, reject) => {
    let answered = false;
    const finish = () => {
      rl.close();
      // Let the process end once nothing else is waiting on the terminal.
      process.stdin.pause();
    };
    rl.on("SIGINT", () => {
      if (hidden) {
        out.write("\n");
      }
      finish();
      reject(new PromptCancelledError("Cancelled."));
    });
    rl.on("close", () => {
      if (!answered) {
        reject(new PromptCancelledError("Cancelled."));
      }
    });
    rl.question(label, (answer) => {
      answered = true;
      if (hidden) {
        out.write("\n");
      }
      finish();
      resolve(answer.trim());
    });
    muted = hidden;
  });
}

/**
 * The command that opens a link here, or null to only print it: `open` on macOS (REMY_ID_BROWSER
 * names the app there, e.g. "Google Chrome"), `xdg-open` on Linux and the BSDs when installed,
 * `start` on Windows. REMY_ID_BROWSER=none prints only, everywhere (agents use their own browser).
 */
export function openerCommand(
  url: string,
  platform: NodeJS.Platform,
  browser: string | undefined,
  has: (tool: string) => boolean,
): Array<string> | null {
  const app = browser?.trim();
  if (app?.toLowerCase() === "none") {
    return null;
  }
  if (platform === "darwin") {
    return app ? ["open", "-a", app, url] : ["open", url];
  }
  if (platform === "win32") {
    // `start` is cmd's own; the empty "" is the window title, so a quoted URL isn't taken for one.
    return ["cmd", "/c", "start", '""', url.replaceAll("&", "^&")];
  }
  return has("xdg-open") ? ["xdg-open", url] : null;
}

/** The clipboard command, or null where there is none to rely on (only macOS's pbcopy is used). */
export function clipboardCommand(platform: NodeJS.Platform): Array<string> | null {
  return platform === "darwin" ? ["pbcopy"] : null;
}

/**
 * How to stop a process and every child it started (a hung `mise run` or `bunx void` leaves
 * grandchildren): `taskkill /T` on Windows; elsewhere its children found with `pgrep -P` when
 * installed, else the process alone.
 */
export function treeKillPlan(
  platform: NodeJS.Platform,
  has: (tool: string) => boolean,
): "taskkill" | "pgrep" | "single" {
  if (platform === "win32") {
    return "taskkill";
  }
  return has("pgrep") ? "pgrep" : "single";
}
