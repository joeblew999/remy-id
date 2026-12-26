import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { appTarget } from "./targets";

function parseTarget(argv: Array<string>): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target") {
      return argv[i + 1];
    }
    if (arg?.startsWith("--target=")) {
      return arg.slice("--target=".length);
    }
  }
  return process.env.REMY_APP_TARGET;
}

const target = appTarget(parseTarget(process.argv.slice(2)));
const lockPath = new URL("./void.lock.json", import.meta.url);
const lockBackup =
  target.name !== "production" && existsSync(lockPath) ? readFileSync(lockPath, "utf8") : null;
const lockExisted = existsSync(lockPath);

process.stdout.write(`Deploying ${target.workerName} (${target.name}) -> ${target.url}\n`);
process.stdout.write(`  Issuer:   ${target.issuer}\n`);
process.stdout.write(`  Audience: ${target.audience}\n`);

// Ensure shared R2 media bucket exists (idempotent; succeeds or already exists).
spawnSync("bunx", ["wrangler@4", "r2", "bucket", "create", "remy-id-media"], {
  stdio: "ignore",
});

try {
  const res = spawnSync("bunx", ["void", "deploy", "--platform", "cloudflare"], {
    stdio: "inherit",
    env: { ...process.env, REMY_APP_TARGET: target.name },
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
} finally {
  if (target.name !== "production") {
    if (lockBackup !== null) {
      writeFileSync(lockPath, lockBackup);
    } else if (!lockExisted && existsSync(lockPath)) {
      rmSync(lockPath);
    }
  }
}

// Live smoke check
const health = await fetch(`${target.url}/health`);
if (!health.ok) {
  throw new Error(`Health check failed: ${health.status}`);
}
const login = await fetch(`${target.url}/auth/login`, { redirect: "manual" });
if (login.status !== 302) {
  throw new Error(`Expected 302 from /auth/login, got ${login.status}`);
}
process.stdout.write(`Verified live ${target.name}: ${target.url} (health 200, /auth/login 302)\n`);
