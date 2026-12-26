// `bun run client:prove`: the example signs in with the LOCAL Remy ID on every simulator
// and emulator that is running, end to end (flows/*.yaml, played by Maestro). Nothing reaches
// production, Apple or Google.
//
// Starts `bunx vp dev --port 5174` automatically when not already running (and stops it on exit).
// Needs a booted iPhone simulator, an Android emulator, or both.
// It installs the app (unless `--skip-build`), plays the flows on the phones side by side, then
// deletes the people it made. The app stays installed and registered, so it can be used by hand.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { platform as hostPlatform } from "node:os";
import { join } from "node:path";
import { TEST_SIGN_IN_CODE } from "../../server/lib/auth/test-sign-in";
import {
  EXAMPLE,
  ORIGIN,
  REPO,
  STAGING,
  ensureLocalRemyId,
  fail,
  readyRemyId,
  run,
  say,
  sql,
} from "./local";

interface Phone {
  platform: "ios" | "android";
  id: string;
  email: string;
}

const ONLY_IOS = Bun.argv.includes("--ios");
const ONLY_ANDROID = Bun.argv.includes("--android");

async function phones(): Promise<Array<Phone>> {
  const [ios, android] = await Promise.all([
    hostPlatform() === "darwin" && !ONLY_ANDROID
      ? run(["xcrun", "simctl", "list", "devices", "booted"])
      : { ok: true, out: "" },
    !ONLY_IOS ? run(["adb", "devices"]) : { ok: true, out: "" },
  ]);
  const iphone = /iPhone.*\(([0-9A-F-]{36})\) \(Booted\)/.exec(ios.out)?.[1];
  const emulator = /^(emulator-\d+)\tdevice$/m.exec(android.out)?.[1];
  const found: Array<Phone> = [];
  if (iphone) {
    found.push({ platform: "ios", id: iphone, email: "capacitor-ios@remy-id.test" });
  }
  if (emulator) {
    found.push({ platform: "android", id: emulator, email: "capacitor-android@remy-id.test" });
  }
  return found;
}

/** The newest code mailed to `email`, from Void's dev inbox (newest first). */
async function inboxCode(email: string): Promise<string | null> {
  const token = (await Bun.file(join(REPO, ".void", "dev-trigger-token")).text()).trim();
  const res = await fetch(`${ORIGIN}/__void/inbox`, { headers: { "x-void-dev-trigger": token } });
  if (!res.ok) {
    const body = (await res.text()).trim();
    throw new Error(
      `dev inbox at ${ORIGIN}/__void/inbox returned HTTP ${res.status}: ${body}\n` +
        `Make sure \`bunx vp dev --port 5174\` is running from this checkout (${REPO}).`,
    );
  }
  for (const [row] of (await res.text()).matchAll(/<tr>.*?<\/tr>/gs)) {
    const code = />\s*(\d{6}) is your /.exec(row)?.[1];
    if (code && row.includes(email)) {
      return code;
    }
  }
  return null;
}

function startVideoRecording(phone: Phone, outDir: string): () => Promise<void> {
  const videoPath = join(outDir, "flow.mp4");
  if (phone.platform === "ios") {
    const proc = Bun.spawn(
      ["xcrun", "simctl", "io", phone.id, "recordVideo", "--codec=h264", "--force", videoPath],
      { stdout: "ignore", stderr: "ignore" },
    );
    return async () => {
      proc.kill("SIGINT");
      await proc.exited;
      say(`saved ${phone.platform} video: ${videoPath}`);
    };
  }
  const proc = Bun.spawn(["adb", "-s", phone.id, "shell", "screenrecord", "/sdcard/flow.mp4"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return async () => {
    proc.kill("SIGINT");
    await proc.exited;
    await run(["adb", "-s", phone.id, "pull", "/sdcard/flow.mp4", videoPath]);
    await run(["adb", "-s", phone.id, "shell", "rm", "-f", "/sdcard/flow.mp4"]);
    say(`saved ${phone.platform} video: ${videoPath}`);
  };
}

function collectScreenshots(maestroDir: string, outDir: string) {
  if (!existsSync(maestroDir)) {
    return;
  }
  for (const entry of readdirSync(maestroDir, { withFileTypes: true })) {
    const full = join(maestroDir, entry.name);
    if (entry.isDirectory()) {
      collectScreenshots(full, outDir);
    } else if (entry.name.endsWith(".png") && maestroDir.endsWith("takeScreenshot")) {
      copyFileSync(full, join(outDir, entry.name));
    }
  }
}

async function play(phone: Phone, flow: string, outDir: string, code = ""): Promise<boolean> {
  const started = Date.now();
  const maestroDir = join(outDir, "maestro", flow);
  rmSync(maestroDir, { recursive: true, force: true });
  const values = ["-e", `EMAIL=${phone.email}`, "-e", `CODE=${code}`];
  const file = join(EXAMPLE, "flows", `${flow}.yaml`);
  const played = await run(
    ["maestro", "--device", phone.id, "test", "--debug-output", maestroDir, ...values, file],
    EXAMPLE,
  );
  collectScreenshots(maestroDir, outDir);
  const seconds = Math.round((Date.now() - started) / 1000);
  say(`${played.ok ? "ok  " : "FAIL"} ${phone.platform}: ${flow} (${seconds}s)`);
  if (!played.ok) {
    say(
      played.out
        .split("\n")
        .filter((line) => /FAILED|rror|false/.test(line))
        .join("\n"),
    );
  }
  return played.ok;
}

async function prove(phone: Phone): Promise<boolean> {
  const outDir = join(EXAMPLE, "artifacts", phone.platform);
  mkdirSync(outDir, { recursive: true });
  const stopVideo = startVideoRecording(phone, outDir);
  try {
    if (STAGING) {
      // Single continuous Maestro flow — zero JVM restarts, smooth ~35s video.
      return await play(phone, "app", outDir, TEST_SIGN_IN_CODE);
    }
    const before = await inboxCode(phone.email);
    if (!(await play(phone, "1-ask-for-a-code", outDir))) {
      return false;
    }
    const code = await inboxCode(phone.email);
    if (!code || code === before) {
      say(`FAIL ${phone.platform}: no new code for ${phone.email} in the dev inbox`);
      return false;
    }
    return (
      (await play(phone, "2-sign-in", outDir, code)) &&
      (await play(phone, "3-plugins-and-cancel", outDir))
    );
  } finally {
    await stopVideo();
  }
}

async function install(found: Array<Phone>) {
  // One at a time: both builds start by copying the same page into the phone projects.
  for (const phone of found) {
    say(`building and installing (bun run ${phone.platform})…`);
    const built = await run(
      ["bun", "run", phone.platform, "--", "--target", phone.id, ...(STAGING ? ["--staging"] : [])],
      EXAMPLE,
    );
    if (!built.ok) {
      fail(built.out.slice(-4000));
    }
  }
}

const MEDIA_BUCKET = "remy-id-media";
const MEDIA_ORIGIN = "https://remy-id-worker.gedw99.workers.dev/media";
const PUBLISH = Bun.argv.includes("--publish") || Bun.argv.includes("--publish-only");
const PUBLISH_ONLY = Bun.argv.includes("--publish-only");

async function publishArtifacts(): Promise<void> {
  const platforms: Array<"ios" | "android"> = ["ios", "android"];
  const files = [
    { name: "01-signed-out.png", contentType: "image/png" },
    { name: "02-sign-in-code.png", contentType: "image/png" },
    { name: "03-signed-in.png", contentType: "image/png" },
    { name: "04-note-saved.png", contentType: "image/png" },
    { name: "05-device-and-plugins.png", contentType: "image/png" },
    { name: "flow.mp4", contentType: "video/mp4" },
  ];
  let uploaded = 0;
  for (const platform of platforms) {
    const dir = join(EXAMPLE, "artifacts", platform);
    for (const file of files) {
      const localPath = join(dir, file.name);
      if (!existsSync(localPath)) {
        continue;
      }
      const key = `${platform}/${file.name}`;
      const res = await run([
        "bunx",
        "wrangler@4",
        "r2",
        "object",
        "put",
        `${MEDIA_BUCKET}/${key}`,
        "--file",
        localPath,
        "--content-type",
        file.contentType,
        "--remote",
      ]);
      if (!res.ok) {
        fail(`Failed to upload ${key} to R2:\n${res.out}`);
      }
      say(`published ${MEDIA_ORIGIN}/${key}`);
      uploaded += 1;
    }
  }
  if (uploaded === 0) {
    fail("No artifacts found in apps/mobile/artifacts/{ios,android}/ to publish.");
  }
}

if (PUBLISH_ONLY) {
  await publishArtifacts();
} else {
  const stopServer = await ensureLocalRemyId();
  try {
    await readyRemyId();
    const found = await phones();
    if (found.length === 0) {
      fail("No phone is running: boot an iPhone simulator or an Android emulator first.");
    }
    if (Bun.argv.includes("--skip-build")) {
      const bundle = Bun.file(join(EXAMPLE, "dist", "main.js"));
      if (!(await bundle.exists()) || !(await bundle.text()).includes(ORIGIN)) {
        fail(
          `--skip-build cannot be used: dist/main.js was not built for ${ORIGIN}. ` +
            `Run without --skip-build to rebuild.`,
        );
      }
    } else {
      await install(found);
    }
    if (!STAGING && found.some((phone) => phone.platform === "android")) {
      await run(["adb", "reverse", "tcp:5174", "tcp:5174"]);
    }

    let passed = false;
    try {
      passed = (await Promise.all(found.map(prove))).every(Boolean);
    } finally {
      // Their sessions and consents go with them (foreign keys).
      // Staging keeps its two test people: there is no local database to delete them from.
      if (!STAGING) {
        const emails = found.map(({ email }) => `'${email}'`).join(", ");
        await sql(`DELETE FROM user WHERE email IN (${emails})`);
      }
    }
    if (!passed) {
      fail("\nFAILED");
    }
    if (PUBLISH) {
      await publishArtifacts();
    }
    say("\nALL PASS");
  } finally {
    stopServer();
  }
}
