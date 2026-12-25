// `bun run client:capacitor:ios` and `client:capacitor:android`: makes sure the local Remy ID is
// running and knows this app, builds the page, then `cap run` builds the app and opens it on a
// phone (it asks which, or `--target <id>`).
import { EXAMPLE, fail, ORIGIN, readyRemyId, STAGING } from "./local";

const [platform, ...rest] = Bun.argv.slice(2).filter((arg) => arg !== "--staging");
if (platform !== "ios" && platform !== "android") {
  fail("usage: run.ts <ios|android> [--staging] [--target <id>]");
}

function step(cmd: Array<string>, cwd = EXAMPLE) {
  const done = Bun.spawnSync(cmd, {
    cwd,
    env: { ...Bun.env, REMY_ID_ORIGIN: ORIGIN },
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (done.exitCode !== 0) {
    fail(`failed: ${cmd.join(" ")}`);
  }
}

await readyRemyId();
step(["bun", "run", "build"]);
// The emulator reaches this computer's Remy ID through the forwarded port.
const ports = platform === "android" && !STAGING ? ["--forwardPorts", "5174:5174"] : [];
step(["bunx", "cap", "run", platform, ...ports, ...rest]);
