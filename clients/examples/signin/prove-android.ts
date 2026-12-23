// `bun run client:prove:android`: the example app on an Android emulator signs in with the local
// Remy ID through the phone's sign-in sheet (Auth Tab), end to end. Local only; nothing reaches
// production, Apple or Google.
//
// 1. Builds the APK (`bun run client:android`) unless `--skip-build`.
// 2. Needs a running emulator or device (`--avd <name>` boots one headless and read-only, so
//    nothing it does persists, and shuts it down at the end). `adb reverse` makes the phone's
//    localhost:5174 the local Remy ID.
// 3. Registers the example's native client (as `bun run client:prove` does) and installs the app.
// 4. Plays the person with adb (uiautomator for what is on screen, `input` to tap and type) and
//    reads the email code from Void's dev inbox, as cli/prove-native.ts does:
//    - sign-in    "Use another account": an ephemeral sheet (prompt=login) shows Remy ID's page
//                 whatever the browser remembers; email code; the app is signed in
//    - refresh    a forced refresh rotates the refresh token (stored again in the Keystore store)
//    - restore    after the app is killed, it restores the session from the Keystore store
//    - sign-out   revokes at Remy ID and deletes the stored session
//    - apple      the Apple button opens Remy ID's page in the sheet (one tap with the browser's
//                 Remy ID session)
//    - cancel     closing the sheet is `cancelled` and leaves the session alone
// 5. Always: uninstalls the app, deletes the client, removes the port reverse.
import { join } from "node:path";

const EXAMPLE = import.meta.dir;
const REPO = join(EXAMPLE, "..", "..", "..");
const PACKAGE = "net.ubuntusoftware.remyid.example";
const CLIENT_ID = "remy-id-example";
const EMAIL = "admin@remy-id.test";
const APK = join(
  EXAMPLE,
  "gen",
  "android",
  "app",
  "build",
  "outputs",
  "apk",
  "universal",
  "debug",
  "app-universal-debug.apk",
);

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const origin = (flag("url") ?? "http://localhost:5174").replace(/\/$/, "");
const target = new URL(origin);
if (!["localhost", "127.0.0.1"].includes(target.hostname)) {
  fail(`Refusing ${origin}: the proof registers and deletes a client; run it locally.`);
}
const port = target.port || "80";

function say(line: string) {
  process.stdout.write(`${line}\n`);
}

function fail(line: string): never {
  process.stderr.write(`${line}\n`);
  process.exit(2);
}

let failures = 0;
function check(pass: boolean, step: string, detail = "") {
  say(`${pass ? "ok  " : "FAIL"} ${step}${detail ? `  (${detail})` : ""}`);
  if (!pass) {
    failures++;
  }
  return pass;
}

function run(cmd: Array<string>, env: Record<string, string> = {}) {
  const done = Bun.spawnSync(cmd, {
    cwd: REPO,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { ok: done.exitCode === 0, out: done.stdout.toString(), err: done.stderr.toString() };
}

function adb(args: Array<string>) {
  return run(["adb", ...args]);
}

function admin(args: Array<string>) {
  return run(["bun", "cli/admin.ts", ...args], { REMY_ID_URL: origin });
}

// --- what is on screen ---------------------------------------------------------------------------

interface UiNode {
  text: string;
  desc: string;
  cls: string;
  x: number;
  y: number;
}

const XML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#10;": "\n",
};

function unescapeXml(text: string): string {
  return text.replaceAll(/&(?:amp|lt|gt|quot|apos|#10);/g, (entity) => XML_ENTITIES[entity] ?? "");
}

/** The on-screen nodes (text, class, centre), from uiautomator. WebView content is included. */
function screen(): Array<UiNode> {
  adb(["shell", "uiautomator", "dump", "/sdcard/remy-id-ui.xml"]);
  const xml = adb(["shell", "cat", "/sdcard/remy-id-ui.xml"]).out;
  const nodes: Array<UiNode> = [];
  for (const [node] of xml.matchAll(/<node [^>]*>/g)) {
    const text = /text="([^"]*)"/.exec(node)?.[1] ?? "";
    const desc = /content-desc="([^"]*)"/.exec(node)?.[1] ?? "";
    const cls = /class="([^"]*)"/.exec(node)?.[1] ?? "";
    const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (!bounds) {
      continue;
    }
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    nodes.push({
      text: unescapeXml(text),
      desc: unescapeXml(desc),
      cls,
      x: (x1 + x2) / 2,
      y: (y1 + y2) / 2,
    });
  }
  return nodes;
}

async function waitFor(
  find: (nodes: Array<UiNode>) => UiNode | undefined,
  seconds: number,
): Promise<UiNode | undefined> {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const found = find(screen());
    if (found) {
      return found;
    }
    await Bun.sleep(700);
  }
  return undefined;
}

const byText = (text: string | RegExp) => (nodes: Array<UiNode>) =>
  nodes.find((n) => (typeof text === "string" ? n.text === text : text.test(n.text)));

function tapAt(node: UiNode) {
  adb(["shell", "input", "tap", String(Math.round(node.x)), String(Math.round(node.y))]);
}

async function tap(text: string | RegExp, seconds = 20): Promise<boolean> {
  const node = await waitFor(byText(text), seconds);
  if (node) {
    tapAt(node);
  }
  return node !== undefined;
}

/** The app's status line ("Signed in as …" / "Signed out"). */
async function status(want: RegExp, seconds = 20): Promise<string> {
  const node = await waitFor(byText(want), seconds);
  return node?.text ?? (byText(/^Signed |^Could not/)(screen())?.text || "(no status)");
}

/** The app's log panel, the line `want` matches. */
async function logLine(want: RegExp, seconds = 20): Promise<string | undefined> {
  const node = await waitFor(
    (nodes) => nodes.find((n) => n.text.split("\n").some((line) => want.test(line))),
    seconds,
  );
  return node?.text.split("\n").find((line) => want.test(line));
}

/** Native plugin calls since `logcat -c` (`storeSave`, `storeDelete`, `authSession`, …). */
function nativeCalls(): Array<string> {
  const log = adb(["logcat", "-d", "-s", "Tauri/Plugin:V"]).out;
  return [...log.matchAll(/pluginId: remy-id, command: (\w+)/g)].map((m) => m[1]);
}

// --- the person ----------------------------------------------------------------------------------

const INBOX_ROW =
  /(\d{6}) is your Remy sign-in code<\/a><\/td>\s*<td>[^<]*<\/td>\s*<td>([^<]+)<\/td>/g;

/** Newest sign-in code mailed to EMAIL in Void's dev inbox (rows are newest first), or null. */
async function newestInboxCode(): Promise<string | null> {
  const tokenFile = Bun.file(join(REPO, ".void", "dev-trigger-token"));
  if (!(await tokenFile.exists())) {
    return null;
  }
  const res = await fetch(`${origin}/__void/inbox`, {
    headers: { "x-void-dev-trigger": (await tokenFile.text()).trim() },
  });
  for (const match of (await res.text()).matchAll(INBOX_ROW)) {
    if (match[2].trim().toLowerCase() === EMAIL) {
      return match[1];
    }
  }
  return null;
}

/**
 * Whatever the sheet shows until Remy ID's email field: Chrome's first-run screens are skipped.
 * Resolves false when the sheet finished by itself (a browser session made it one tap).
 */
async function untilEmailField(seconds = 40): Promise<boolean> {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const nodes = screen();
    const skip = nodes.find((n) => /^(Use without an account|No thanks|Got it)$/.test(n.text));
    if (skip) {
      tapAt(skip);
    } else if (nodes.some((n) => n.cls === "android.widget.EditText")) {
      return true;
    } else if (nodes.some((n) => n.text.startsWith("Signed in as")) && !nodes.some(isSheet)) {
      return false;
    }
    await Bun.sleep(700);
  }
  return false;
}

const isSheet = (n: UiNode) => n.text === "Sign in to Remy" || n.text.includes("localhost:");

/** Email code on Remy ID's page in the sheet. */
async function playThePerson(): Promise<boolean> {
  const field = await waitFor((nodes) => nodes.find((n) => n.cls === "android.widget.EditText"), 5);
  if (!field) {
    return false;
  }
  const before = await newestInboxCode();
  tapAt(field);
  adb(["shell", "input", "text", EMAIL]);
  adb(["shell", "input", "keyevent", "111"]); // hide the keyboard
  if (!(await tap("Send sign-in code"))) {
    return false;
  }
  if (!(await waitFor(byText("Check your email"), 20))) {
    return false;
  }
  let code: string | null = null;
  for (let i = 0; i < 30 && (code === null || code === before); i++) {
    await Bun.sleep(500);
    code = await newestInboxCode();
  }
  if (code === null || code === before) {
    return false;
  }
  adb(["shell", "input", "text", code]);
  return tap("Verify and sign in");
}

/** Closes the sheet as a person would: its close button, else Back (the first Back may only hide
 *  the keyboard). True once the app is in front again. */
async function closeSheet(): Promise<boolean> {
  for (let i = 0; i < 4; i++) {
    const nodes = screen();
    if (nodes.some((n) => n.text === "Remy ID Example")) {
      return true;
    }
    const close = nodes.find((n) => /^Close/i.test(n.desc));
    if (close) {
      tapAt(close);
    } else {
      adb(["shell", "input", "keyevent", "4"]);
    }
    await Bun.sleep(1000);
  }
  return screen().some((n) => n.text === "Remy ID Example");
}

async function launch() {
  adb(["shell", "am", "force-stop", PACKAGE]);
  adb(["shell", "am", "start", "-n", `${PACKAGE}/.MainActivity`]);
  await waitFor(byText("Remy ID Example"), 30);
}

// --- the run -------------------------------------------------------------------------------------

async function bootIfAsked(): Promise<Bun.Subprocess | undefined> {
  const devices = adb(["devices"])
    .out.split("\n")
    .slice(1)
    .filter((l) => l.includes("\tdevice"));
  if (devices.length > 0) {
    return undefined;
  }
  const avd = flag("avd");
  if (!avd) {
    fail("No emulator or device: start one, or pass --avd <name> to boot one headless.");
  }
  const emulator = join(process.env.ANDROID_HOME ?? "", "emulator", "emulator");
  const flags = ["-no-window", "-read-only", "-no-snapshot-save", "-no-audio", "-no-boot-anim"];
  const proc = Bun.spawn([emulator, "-avd", avd, ...flags], { stdout: "ignore", stderr: "ignore" });
  say(`booting ${avd} (read-only, headless)…`);
  const booted = run([
    "timeout",
    "300",
    "adb",
    "wait-for-device",
    "shell",
    'while [ "$(getprop sys.boot_completed)" != "1" ]; do sleep 2; done',
  ]);
  if (!booted.ok) {
    proc.kill();
    fail(`${avd} did not boot`);
  }
  return proc;
}

function cleanUp(emulator: Bun.Subprocess | undefined) {
  say("\ncleanup");
  adb(["shell", "am", "force-stop", PACKAGE]);
  check(adb(["uninstall", PACKAGE]).ok, "app uninstalled (its stored session goes with it)");
  admin(["clients", "disable", CLIENT_ID]);
  const deleted = admin(["clients", "delete", CLIENT_ID, "--yes"]);
  check(deleted.ok, `client ${CLIENT_ID} deleted`, deleted.ok ? "" : deleted.err.trim());
  adb(["reverse", "--remove", `tcp:${port}`]);
  adb(["shell", "rm", "-f", "/sdcard/remy-id-ui.xml"]);
  if (emulator) {
    adb(["emu", "kill"]);
    emulator.kill();
  }
}

async function main() {
  const health = await fetch(`${origin}/health`).catch(() => null);
  if (!health?.ok) {
    fail(`Remy ID is not answering at ${origin} (start it with bun run dev).`);
  }
  if (!process.argv.includes("--skip-build")) {
    say("building the APK (bun run client:android)…");
    const built = run(["bun", "run", "client:android"]);
    if (!built.ok) {
      fail(`${built.out.slice(-4000)}\n${built.err.slice(-4000)}`);
    }
  }
  if (!(await Bun.file(APK).exists())) {
    fail(`No APK at ${APK}: run bun run client:android.`);
  }
  const emulator = await bootIfAsked();

  say(`→ ${origin}`);
  admin(["clients", "disable", CLIENT_ID]);
  admin(["clients", "delete", CLIENT_ID, "--yes"]);
  adb(["uninstall", PACKAGE]);
  try {
    const registered = admin([
      "clients",
      "register",
      "--name",
      "Remy ID client example (Android proof)",
      "--type",
      "native",
      "--client-id",
      CLIENT_ID,
      "--redirect",
      `${PACKAGE}:/oauth/callback`,
    ]);
    if (!check(registered.ok, `native client ${CLIENT_ID} registered`, registered.err.trim())) {
      return;
    }
    check(
      adb(["reverse", `tcp:${port}`, `tcp:${port}`]).ok,
      `the phone's localhost:${port} is Remy ID`,
    );
    check(adb(["install", "-r", APK]).ok, "app installed");

    say("\nsign-in");
    adb(["logcat", "-c"]);
    await launch();
    check((await status(/^Signed out$/)) === "Signed out", "a fresh install is signed out");
    await tap("Use another account");
    const typed = (await untilEmailField()) && (await playThePerson());
    check(typed, "the sheet showed Remy ID's page; the person signed in with the email code");
    const signedIn = await status(/^Signed in as /, 30);
    check(signedIn.startsWith(`Signed in as ${EMAIL}`), "the app is signed in", signedIn);
    const calls = nativeCalls();
    check(calls.includes("authSession"), "Rust opened the sheet (native authSession)");
    check(calls.includes("storeSave"), "the session went to the Keystore store (native storeSave)");

    say("\nrefresh");
    adb(["logcat", "-c"]);
    await tap("Refresh");
    const refreshed = await logLine(/^refreshed: /);
    check(refreshed !== undefined, "a forced refresh returns a new access token", refreshed ?? "");
    check(nativeCalls().includes("storeSave"), "the rotated refresh token was stored");

    say("\nrestore");
    adb(["logcat", "-c"]);
    await launch();
    const restored = await status(/^Signed in as /, 30);
    check(restored.startsWith(`Signed in as ${EMAIL}`), "after a restart the session is restored");
    check(nativeCalls().includes("storeLoad"), "from the Keystore store (native storeLoad)");

    say("\nsign-out");
    adb(["logcat", "-c"]);
    await tap("Sign out");
    const out = await logLine(/^signed out /);
    check(out === "signed out (revoked: true)", "sign-out revokes at Remy ID", out ?? "");
    check(nativeCalls().includes("storeDelete"), "and deletes the stored session");
    check((await status(/^Signed out$/)) === "Signed out", "the app is signed out");

    say("\napple");
    await tap("Sign in with Apple");
    const askedAgain = await untilEmailField(15);
    const apple = askedAgain ? await playThePerson() : true;
    const viaApple = await status(/^Signed in as /, 30);
    check(
      apple && viaApple.startsWith(`Signed in as ${EMAIL}`),
      "the Apple button signs in on Remy ID's page in the sheet",
      askedAgain ? "email code on the page" : "one tap: the browser's Remy ID session",
    );

    say("\ncancel");
    await tap("Use another account");
    const page = await waitFor(
      (nodes) => nodes.find((n) => n.cls === "android.widget.EditText"),
      30,
    );
    check(page !== undefined, "the ephemeral sheet asks again (no browser session, prompt=login)");
    check(await closeSheet(), "the person closes the sheet");
    const cancelled = await logLine(/^another-account: /);
    check(
      cancelled?.startsWith("another-account: cancelled") ?? false,
      "closing the sheet is cancelled",
      cancelled ?? "",
    );
    const still = await status(/^Signed in as /);
    check(still.startsWith(`Signed in as ${EMAIL}`), "and the session is untouched");
    await tap("Sign out");
    check((await logLine(/^signed out /)) === "signed out (revoked: true)", "signed out again");
  } finally {
    cleanUp(emulator);
  }
  say(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

await main();
