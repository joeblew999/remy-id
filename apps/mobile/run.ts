// `bun run client:ios` and `client:android`: makes sure the local Remy ID is
// running and knows this app, builds the page, then `cap run` builds the app and opens it on a
// phone (it asks which, or `--target <id>`).
import { EXAMPLE, fail, ORIGIN, readyRemyId, STAGING } from "./local";

const [platform, ...rest] = Bun.argv.slice(2).filter((arg) => arg !== "--staging");
if (platform !== "ios" && platform !== "android") {
  fail("usage: run.ts <ios|android> [--staging] [--target <id>]");
}

function step(cmd: Array<string>, cwd = EXAMPLE) {
  const apiOrigin = STAGING
    ? "https://remy-id-worker-staging.gedw99.workers.dev"
    : "https://remy-id-worker.gedw99.workers.dev";
  const done = Bun.spawnSync(cmd, {
    cwd,
    env: {
      ...Bun.env,
      REMY_ID_ORIGIN: ORIGIN,
      PROTECTED_API_ORIGIN: Bun.env.PROTECTED_API_ORIGIN ?? apiOrigin,
    },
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
