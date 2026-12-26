/**
 * Repeatable wireless install onto any paired physical iPhone/iPad over Wi-Fi or USB.
 *
 * Works for any developer on any Mac (zero hardcoded UDIDs or Apple Team IDs):
 *   1. Auto-detects your paired physical iPhone via `xcrun devicectl` (or `--udid <id>`).
 *   2. Auto-detects your Apple Development Team ID from macOS Keychain (or `--team <id>` / `APPLE_TEAM_ID`).
 *   3. Builds the web bundle, runs `cap sync ios`, compiles & signs with `xcodebuild`,
 *      installs wirelessly via `devicectl device install app`, and launches on your phone.
 *
 * Usage:
 *   bun run --cwd apps/mobile ios:device              # production Remy ID + Void app
 *   bun run --cwd apps/mobile ios:device -- --staging # staging Remy ID + Void app
 *   bun run --cwd apps/mobile ios:device -- --open    # open Xcode for one-time device registration
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { fail } from "./local";

const DEFAULT_BUNDLE_ID = "net.ubuntusoftware.remyid.example";
const STAGING_REMY_ID = "https://remy-id-staging.ubuntusoftware.net";
const STAGING_API = "https://remy-id-worker-staging.gedw99.workers.dev";
const PROD_REMY_ID = "https://remy-id.ubuntusoftware.net";
const PROD_API = "https://remy-id-worker.gedw99.workers.dev";

const DevicectlSchema = z.object({
  result: z
    .object({
      devices: z
        .array(
          z.object({
            hardwareProperties: z
              .object({
                reality: z.string().optional(),
                udid: z.string().optional(),
                marketingName: z.string().optional(),
              })
              .optional(),
            deviceProperties: z.object({ name: z.string().optional() }).optional(),
            connectionProperties: z.object({ pairingState: z.string().optional() }).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

interface Args {
  udid?: string;
  team?: string;
  bundleId: string;
  staging: boolean;
  open: boolean;
}

function parseArgs(argv: Array<string>): Args {
  const out: Args = { bundleId: DEFAULT_BUNDLE_ID, staging: false, open: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--staging") {
      out.staging = true;
    } else if (arg === "--open") {
      out.open = true;
    } else if (arg === "--udid") {
      out.udid = argv[++i];
    } else if (arg === "--team") {
      out.team = argv[++i];
    } else if (arg === "--bundle-id") {
      out.bundleId = argv[++i] ?? DEFAULT_BUNDLE_ID;
    }
  }
  return out;
}

async function print(text: string): Promise<void> {
  await Bun.write(Bun.stdout, `${text}\n`);
}

function run(cmd: Array<string>, env?: Record<string, string | undefined>): string {
  const res = Bun.spawnSync(cmd, {
    cwd: import.meta.dir,
    env: { ...Bun.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    const err = new TextDecoder().decode(res.stderr).trim();
    fail(`Command failed (${cmd.join(" ")}):\n${err}`);
  }
  return new TextDecoder().decode(res.stdout);
}

function runInherited(cmd: Array<string>, env?: Record<string, string | undefined>): number {
  const res = Bun.spawnSync(cmd, {
    cwd: import.meta.dir,
    env: { ...Bun.env, ...env },
    stdio: ["inherit", "inherit", "inherit"],
  });
  return res.exitCode ?? 1;
}

interface PhysicalDevice {
  name: string;
  udid: string;
  model: string;
}

function detectPhysicalIosDevice(): PhysicalDevice | null {
  const jsonFile = join(tmpdir(), `remy-devicectl-${crypto.randomUUID()}.json`);
  try {
    const res = Bun.spawnSync(
      ["xcrun", "devicectl", "list", "devices", "--json-output", jsonFile],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    if (res.exitCode !== 0 || !existsSync(jsonFile)) {
      return null;
    }
    const parsed = DevicectlSchema.safeParse(JSON.parse(readFileSync(jsonFile, "utf8")));
    if (!parsed.success) {
      return null;
    }
    for (const dev of parsed.data.result?.devices ?? []) {
      const udid = dev.hardwareProperties?.udid;
      if (
        dev.hardwareProperties?.reality === "physical" &&
        dev.connectionProperties?.pairingState === "paired" &&
        udid
      ) {
        return {
          name: dev.deviceProperties?.name ?? "iOS Device",
          udid,
          model: dev.hardwareProperties.marketingName ?? "iPhone",
        };
      }
    }
    return null;
  } finally {
    if (existsSync(jsonFile)) {
      unlinkSync(jsonFile);
    }
  }
}

function detectAppleTeamId(): string | null {
  const pem = run(["security", "find-certificate", "-c", "Apple Development", "-p"]);
  if (!pem.includes("BEGIN CERTIFICATE")) {
    return null;
  }
  const proc = Bun.spawnSync(["openssl", "x509", "-noout", "-subject"], {
    stdin: new TextEncoder().encode(pem),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    return null;
  }
  const subject = new TextDecoder().decode(proc.stdout);
  const match = /OU=([A-Z0-9]{10})/.exec(subject);
  return match?.[1] ?? null;
}

const args = parseArgs(Bun.argv.slice(2));

if (args.open) {
  await print("Opening Xcode project for one-time Signing & Device Registration…");
  runInherited(["open", "ios/App/App.xcodeproj"]);
} else {
  const detected = args.udid
    ? { name: "iOS Device", udid: args.udid, model: "iOS" }
    : detectPhysicalIosDevice();
  if (!detected) {
    fail(
      [
        "No paired physical iPhone/iPad found.",
        "One-time setup:",
        "  1. Enable Settings -> Privacy & Security -> Developer Mode on your iPhone.",
        "  2. Plug in via USB once, open Xcode -> Window -> Devices and Simulators, and enable 'Connect via network'.",
        "  3. Re-run: bun run --cwd apps/mobile ios:device",
      ].join("\n"),
    );
  }

  const teamId = args.team ?? Bun.env.APPLE_TEAM_ID ?? detectAppleTeamId();
  if (!teamId) {
    fail(
      [
        "No Apple Development signing identity found in your macOS Keychain.",
        "Sign in to Xcode -> Settings -> Accounts with your Apple ID, or pass --team <TEAM_ID>.",
      ].join("\n"),
    );
  }

  const env = {
    REMY_ID_ORIGIN: Bun.env.REMY_ID_ORIGIN ?? (args.staging ? STAGING_REMY_ID : PROD_REMY_ID),
    PROTECTED_API_ORIGIN: Bun.env.PROTECTED_API_ORIGIN ?? (args.staging ? STAGING_API : PROD_API),
  };

  await print(
    [
      `Target device: ${detected.name} (${detected.model}, ${detected.udid})`,
      `Apple Team:    ${teamId}`,
      `Remy ID:       ${env.REMY_ID_ORIGIN}`,
      `Void App API:  ${env.PROTECTED_API_ORIGIN}`,
      "",
    ].join("\n"),
  );

  if (runInherited(["bun", "run", "build"], env) !== 0) {
    fail("Web bundle build failed.");
  }
  if (runInherited(["bunx", "cap", "sync", "ios"], env) !== 0) {
    fail("Capacitor iOS sync failed.");
  }

  const derivedData = join(tmpdir(), "remy-mobile-dd");
  const buildCode = runInherited([
    "xcodebuild",
    "-project",
    "ios/App/App.xcodeproj",
    "-scheme",
    "App",
    "-configuration",
    "Debug",
    "-destination",
    `id=${detected.udid}`,
    "-derivedDataPath",
    derivedData,
    `DEVELOPMENT_TEAM=${teamId}`,
    `PRODUCT_BUNDLE_IDENTIFIER=${args.bundleId}`,
    "CODE_SIGN_STYLE=Automatic",
    "-allowProvisioningUpdates",
    "-allowProvisioningDeviceRegistration",
    "build",
  ]);

  if (buildCode !== 0) {
    fail(
      [
        "",
        "xcodebuild failed. If Xcode reported an unregistered device or missing provisioning profile:",
        "  1. Run: bun run --cwd apps/mobile ios:device -- --open",
        "  2. Select App -> Signing & Capabilities -> Automatically manage signing -> select your Team.",
        "  3. Select your iPhone in the top bar and click 'Register Device'.",
        "  4. Re-run: bun run --cwd apps/mobile ios:device",
      ].join("\n"),
    );
  }

  const appPath = join(derivedData, "Build", "Products", "Debug-iphoneos", "App.app");
  if (
    runInherited([
      "xcrun",
      "devicectl",
      "device",
      "install",
      "app",
      "--device",
      detected.udid,
      appPath,
    ]) !== 0
  ) {
    fail(
      "Wireless install failed. Make sure your iPhone is unlocked and on the same Wi-Fi network.",
    );
  }

  runInherited([
    "xcrun",
    "devicectl",
    "device",
    "process",
    "launch",
    "--device",
    detected.udid,
    args.bundleId,
  ]);
  await print(`\nInstalled and launched ${args.bundleId} on ${detected.name}.`);
}
