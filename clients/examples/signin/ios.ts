// `bun run client:ios`: builds the example app for the iOS simulator; with `--run <device>` it
// also installs it on that simulator and launches it with `--sign-in-at-launch`, so the sign-in
// sheet opens without a tap, and saves a screenshot.
//
// The Xcode project (gen/apple, not committed) comes from `tauri ios init`. Tauri CLI
// 3.0.0-alpha.6 runs `pod install` during init and tries to install CocoaPods when it is missing,
// although nothing here uses pods (the plugin is a Swift package, and Remy Sport has no CocoaPods
// either): init runs with a no-op `pod` on PATH. Init may also `brew install libimobiledevice`
// (the CLI's device tools). XcodeGen comes from mise.
//
// The CLI builds for the simulator only when a simulator runtime of the Xcode SDK's version is
// installed ("Xcode Simulator SDK … is not installed"): `xcodebuild -downloadPlatform iOS`.
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXAMPLE = import.meta.dir;
const REPO = join(EXAMPLE, "..", "..", "..");
const BUNDLE_ID = "net.ubuntusoftware.remyid.example";
const APP = join(EXAMPLE, "gen", "apple", "build", "arm64-sim", "Remy ID Example.app");
const XCODEGEN = "aqua:yonaskolb/XcodeGen@2.49.0";

function say(line: string) {
  process.stdout.write(`${line}\n`);
}

function fail(line: string): never {
  process.stderr.write(`${line}\n`);
  process.exit(2);
}

function step(cmd: Array<string>, cwd: string, env: Record<string, string> = {}) {
  const done = Bun.spawnSync(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (done.exitCode !== 0) {
    fail(`failed: ${cmd.join(" ")}`);
  }
}

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

if (process.platform !== "darwin") {
  fail("iOS builds need a Mac with Xcode.");
}

step(["bun", "run", "client:page"], REPO);
if (!existsSync(join(EXAMPLE, "gen", "apple"))) {
  const shim = mkdtempSync(join(tmpdir(), "remy-id-nopod-"));
  writeFileSync(join(shim, "pod"), '#!/bin/sh\n[ "$1" = "--version" ] && echo 1.16.2\nexit 0\n');
  chmodSync(join(shim, "pod"), 0o755);
  try {
    step(["mise", "x", XCODEGEN, "--", "bun", "tauri", "ios", "init", "--ci"], EXAMPLE, {
      PATH: `${shim}:${process.env.PATH ?? ""}`,
    });
  } finally {
    rmSync(shim, { recursive: true, force: true });
  }
}
step(
  [
    "mise",
    "x",
    XCODEGEN,
    "--",
    "bun",
    "tauri",
    "ios",
    "build",
    "--debug",
    "--target",
    "aarch64-sim",
  ],
  EXAMPLE,
);
say(`built ${APP}`);

const device = flag("run");
if (device) {
  Bun.spawnSync(["xcrun", "simctl", "boot", device]);
  step(["xcrun", "simctl", "install", device, APP], REPO);
  step(["xcrun", "simctl", "launch", device, BUNDLE_ID, "--sign-in-at-launch"], REPO);
  await Bun.sleep(15_000);
  const shot = join(tmpdir(), "remy-id-example-ios.png");
  step(["xcrun", "simctl", "io", device, "screenshot", shot], REPO);
  say(`the sign-in sheet: ${shot}`);
  say(`remove it with: xcrun simctl uninstall ${device} ${BUNDLE_ID}`);
}
