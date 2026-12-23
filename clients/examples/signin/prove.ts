// `bun run client:prove` — the shared client, end to end, in a real Tauri app on macOS against a
// LOCAL Remy ID (default http://localhost:5174; anything but localhost is refused).
//
//   bun run client:prove                  # builds the example app first (bun run client:example)
//   bun run client:prove -- --skip-build  # reuses the last bundle
//
// 1. Registers a throwaway native client `remy-id-example` through the contract (`bun run admin
//    clients register`, signed with BETTER_AUTH_SECRET from fnox).
// 2. Installs the bundled app under ~/.local/share (macOS ignores URL schemes of apps in temp
//    folders, and hands deep links only to bundled apps) and registers it with LaunchServices.
// 3. Runs the app in proof mode, phase by phase. The app writes its authorize URL to a file
//    instead of opening a browser; `cli/prove-native.ts --authorize-url … --open` plays the
//    person (email code from Void's dev inbox) and the browser, and hands Remy ID's redirect to
//    macOS (`open`), which delivers it to the app (deep link) or to its loopback listener.
//    - sign-in   deep link; currentUser; access token from memory; forced refresh (rotation)
//    - restore   a fresh launch restores the session from the Keychain
//    - (here)    the refresh token from before the restore is replayed: Remy ID revokes the family
//    - replayed  a fresh launch finds itself signed out, and the Keychain item is gone
//    - loopback  the Apple button via 127.0.0.1 (desktop: Remy ID's page with idp_hint=apple);
//                sign-out revokes; signed_out afterwards
// 4. Always: quits the app, disables and deletes the client, removes the Keychain item and the
//    installed app.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const EXAMPLE = import.meta.dir;
const REPO = join(EXAMPLE, "..", "..", "..");
const APP_NAME = "Remy ID Example";
const IDENTIFIER = "net.ubuntusoftware.remyid.example";
const CLIENT_ID = "remy-id-example";
const KEYCHAIN_ACCOUNT = `remy-id:${CLIENT_ID}`;
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const BUNDLE = join(REPO, "clients", "target", "release", "bundle", "macos", `${APP_NAME}.app`);
const INSTALL_DIR = join(homedir(), ".local", "share", "remy-id-example");
const INSTALLED = join(INSTALL_DIR, `${APP_NAME}.app`);

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const origin = (flag("url") ?? "http://localhost:5174").replace(/\/$/, "");
if (!["localhost", "127.0.0.1"].includes(new URL(origin).hostname)) {
  fail(`Refusing ${origin}: the proof registers and deletes a client; run it locally.`);
}
if (process.platform !== "darwin") {
  fail("The app proof drives macOS LaunchServices; run it on a Mac.");
}

const ReportSchema = z.object({
  ok: z.boolean(),
  steps: z.array(z.object({ step: z.string(), pass: z.boolean(), detail: z.string() })),
});
const DiscoverySchema = z.object({ token_endpoint: z.string() });
const ErrorSchema = z.object({ error: z.string().optional() });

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

function admin(args: Array<string>) {
  return run(["bun", "cli/admin.ts", ...args], { REMY_ID_URL: origin });
}

/** Whether the app's Keychain item exists (attributes only: reading the secret would prompt). */
function hasKeychainItem(): boolean {
  return run(["security", "find-generic-password", "-s", IDENTIFIER, "-a", KEYCHAIN_ACCOUNT]).ok;
}

/** The refresh token the app found in the Keychain when it launched for `name`. */
function storedAtLaunch(out: string, name: string): string {
  const file = join(out, `keychain-${name}.txt`);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

async function waitFor(file: string, seconds: number): Promise<boolean> {
  for (let i = 0; i < seconds * 4; i++) {
    if (existsSync(file) && readFileSync(file, "utf8").trim()) {
      return true;
    }
    await Bun.sleep(250);
  }
  return false;
}

function quitApp() {
  run(["pkill", "-f", `${APP_NAME}.app/Contents/MacOS/`]);
}

/** One phase: launch in proof mode, play the browser if it signs in, collect the app's report. */
async function phase(out: string, name: string, signsIn: boolean, idpHint?: string) {
  say(`\n${name}`);
  quitApp();
  await Bun.sleep(500);
  rmSync(join(out, "authorize-url.txt"), { force: true });
  const launched = run(["open", "-n", INSTALLED, "--args", "--proof", out, "--phase", name]);
  if (!check(launched.ok, "app launched", launched.err.trim())) {
    return;
  }
  if (signsIn) {
    const urlFile = join(out, "authorize-url.txt");
    if (!check(await waitFor(urlFile, 20), "the app started a sign-in (authorize URL)")) {
      return;
    }
    if (idpHint) {
      const hint = new URL(readFileSync(urlFile, "utf8").trim()).searchParams.get("idp_hint");
      check(hint === idpHint, `the authorize URL names idp_hint=${idpHint}`, String(hint));
    }
    const browser = run([
      "bun",
      "cli/prove-native.ts",
      "--url",
      origin,
      "--authorize-url",
      readFileSync(urlFile, "utf8").trim(),
      "--open",
    ]);
    for (const line of browser.out.trim().split("\n")) {
      say(`     browser: ${line}`);
    }
    check(
      browser.ok,
      "the person signed in on Remy ID; the redirect went to macOS",
      browser.err.trim(),
    );
  }
  const resultFile = join(out, `result-${name}.json`);
  if (!check(await waitFor(resultFile, 60), "the app reported")) {
    return;
  }
  const report = ReportSchema.parse(JSON.parse(readFileSync(resultFile, "utf8")));
  for (const s of report.steps) {
    check(s.pass, `app: ${s.step}`, s.detail);
  }
}

async function replayOldRefreshToken(token: string) {
  say("\nreplay");
  const meta = DiscoverySchema.parse(
    await (await fetch(`${origin}/.well-known/openid-configuration`)).json(),
  );
  const res = await fetch(meta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: token,
      client_id: CLIENT_ID,
    }),
  });
  const body = ErrorSchema.parse(await res.json().catch(() => ({})));
  check(
    res.status === 400 && body.error === "invalid_grant",
    "replaying the rotated refresh token is refused (Remy ID revokes the family)",
    `HTTP ${res.status} ${body.error ?? ""}`,
  );
}

function cleanUp(out: string) {
  say("\ncleanup");
  quitApp();
  admin(["clients", "disable", CLIENT_ID]);
  const deleted = admin(["clients", "delete", CLIENT_ID, "--yes"]);
  check(deleted.ok, `client ${CLIENT_ID} deleted`, deleted.ok ? "" : deleted.err.trim());
  run(["security", "delete-generic-password", "-s", IDENTIFIER, "-a", KEYCHAIN_ACCOUNT]);
  check(!hasKeychainItem(), "no Keychain item left");
  run([LSREGISTER, "-u", INSTALLED]);
  rmSync(INSTALL_DIR, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
}

async function main() {
  const health = await fetch(`${origin}/health`).catch(() => null);
  if (!health?.ok) {
    fail(`Remy ID is not answering at ${origin} (start it with bun run dev).`);
  }
  if (!process.argv.includes("--skip-build")) {
    say("building the example app (bun run client:example)…");
    const built = run(["bun", "run", "client:example"]);
    if (!built.ok) {
      fail(`${built.out.slice(-4000)}\n${built.err.slice(-4000)}`);
    }
  }
  if (!existsSync(BUNDLE)) {
    fail(`No bundle at ${BUNDLE}: run bun run client:example.`);
  }

  say(`→ ${origin}`);
  // A leftover from an interrupted run would make registration fail.
  admin(["clients", "disable", CLIENT_ID]);
  admin(["clients", "delete", CLIENT_ID, "--yes"]);
  run(["security", "delete-generic-password", "-s", IDENTIFIER, "-a", KEYCHAIN_ACCOUNT]);
  const registered = admin([
    "clients",
    "register",
    "--name",
    "Remy ID client example (proof)",
    "--type",
    "native",
    "--client-id",
    CLIENT_ID,
    "--redirect",
    `${IDENTIFIER}:/oauth/callback`,
    "--redirect",
    "http://127.0.0.1/callback",
  ]);
  if (!check(registered.ok, `native client ${CLIENT_ID} registered`, registered.err.trim())) {
    process.exit(1);
  }

  const out = mkdtempSync(join(tmpdir(), "remy-id-example-proof-"));
  try {
    rmSync(INSTALL_DIR, { recursive: true, force: true });
    const copied =
      run(["mkdir", "-p", INSTALL_DIR]).ok && run(["cp", "-R", BUNDLE, INSTALL_DIR]).ok;
    const lsr = run([LSREGISTER, "-f", INSTALLED]);
    check(copied && lsr.ok, `app installed at ${INSTALLED} and registered with LaunchServices`);

    await phase(out, "sign-in", true);
    check(hasKeychainItem(), "the refresh token is in the macOS Keychain", `service ${IDENTIFIER}`);
    await phase(out, "restore", false);
    const beforeRestore = storedAtLaunch(out, "restore");
    check(beforeRestore !== "", "the restore launch found the stored session");
    if (beforeRestore) {
      await replayOldRefreshToken(beforeRestore);
    }
    await phase(out, "replayed", false);
    const afterRestore = storedAtLaunch(out, "replayed");
    check(
      afterRestore !== "" && afterRestore !== beforeRestore,
      "the restore rotated the refresh token and stored the new one",
    );
    check(!hasKeychainItem(), "signed out: the Keychain item was deleted");
    await phase(out, "loopback", true, "apple");
    check(!hasKeychainItem(), "signed out after the loopback sign-in: no Keychain item");
  } finally {
    cleanUp(out);
  }
  say(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

await main();
