// `bun run setup:secrets`: idempotent setup for remy-id secrets matching remy-remotion/cli/r2-key.ts.
// Generates BETTER_AUTH_SECRET automatically if missing, stores it in NodeWarden
// (Projects/remy-id), and pipes it straight into `void secret put` on stdin — never printed.
// Pass `--admin you@example.com` once to store and push ADMIN_EMAILS too.
const root = `${import.meta.dir}/..`;
const FOLDER = "Projects/remy-id";

function stop(message: string): never {
  console.log(`\n${message}`);
  process.exit(1);
}

function run(cmd: Array<string>, input?: string) {
  const done = Bun.spawnSync(cmd, {
    cwd: root,
    env: process.env,
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
  });
  return { ok: done.exitCode === 0, out: done.stdout.toString(), err: done.stderr.toString() };
}

function workerSecretNames() {
  const listed = run(["bunx", "void", "secret", "list"]);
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

async function vaultSet(name: string, value: string) {
  console.log(`...  storing ${name} in NodeWarden (${FOLDER})`);
  const proc = Bun.spawn(["mise", "run", "vault:set", name, "--folder", FOLDER], {
    cwd: root,
    env: { ...process.env, VAULT_VALUE: value, FNOX_NON_INTERACTIVE: "1" },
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
    stop(`mise run vault:set ${name} timed out after 60s. Check NodeWarden is unlocked with: mise run vault:unlock`);
  }
  if (code !== 0) {
    stop(`mise run vault:set ${name} failed (exit ${code}).`);
  }
}

function putSecret(name: string, value: string) {
  const put = run(["bunx", "void", "secret", "put", name], value);
  if (!put.ok) {
    stop(`void secret put ${name} failed:\n${put.err.trim()}${put.out.trim()}`);
  }
  console.log(`ok   ${name} put on the Worker`);
}

function randomSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64");
}

function flagValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const forceSync = process.argv.includes("--sync");
  const onWorker = workerSecretNames();

  // 1. BETTER_AUTH_SECRET — generate once, keep in NodeWarden, pipe straight to Cloudflare.
  const hasAuthOnWorker = /\bBETTER_AUTH_SECRET\b/.test(onWorker);
  const existingAuth = process.env.BETTER_AUTH_SECRET?.trim();
  if (existingAuth && hasAuthOnWorker && !forceSync) {
    console.log("ok   BETTER_AUTH_SECRET already in NodeWarden and on the Worker");
  } else {
    const secret = existingAuth || randomSecret();
    if (!existingAuth) {
      await vaultSet("BETTER_AUTH_SECRET", secret);
      console.log("ok   generated and stored BETTER_AUTH_SECRET in NodeWarden");
    }
    putSecret("BETTER_AUTH_SECRET", secret);
  }

  // 2. ADMIN_EMAILS — from `--admin <email>` or existing NodeWarden value.
  const adminArg = flagValue("--admin")?.trim();
  const adminVal = adminArg || process.env.ADMIN_EMAILS?.trim();
  const hasAdminOnWorker = /\bADMIN_EMAILS\b/.test(onWorker);
  if (adminVal) {
    if (adminArg) {
      await vaultSet("ADMIN_EMAILS", adminVal);
      console.log("ok   stored ADMIN_EMAILS in NodeWarden");
    }
    if (!hasAdminOnWorker || adminArg || forceSync) {
      putSecret("ADMIN_EMAILS", adminVal);
    } else {
      console.log("ok   ADMIN_EMAILS already on the Worker");
    }
  } else if (!hasAdminOnWorker) {
    console.log("skip ADMIN_EMAILS not set yet (run: bun run setup:secrets -- --admin you@example.com)");
  } else {
    console.log("ok   ADMIN_EMAILS already on the Worker");
  }

  // 3. Optional Turnstile keys — from flags or existing NodeWarden values.
  const optionalPairs: Array<{ name: string; flag: string }> = [
    { name: "TURNSTILE_SITE_KEY", flag: "--turnstile-site" },
    { name: "TURNSTILE_SECRET_KEY", flag: "--turnstile-secret" },
  ];
  for (const { name, flag } of optionalPairs) {
    const argVal = flagValue(flag)?.trim();
    const val = argVal || process.env[name]?.trim();
    const hasOnWorker = new RegExp(`\\b${name}\\b`).test(onWorker);
    if (val) {
      if (argVal) {
        await vaultSet(name, val);
        console.log(`ok   stored ${name} in NodeWarden`);
      }
      if (!hasOnWorker || argVal || forceSync) {
        putSecret(name, val);
      } else {
        console.log(`ok   ${name} already on the Worker`);
      }
    } else if (!hasOnWorker) {
      console.log(`skip ${name} not set (optional; pass ${flag} <value> to enable Turnstile)`);
    } else {
      console.log(`ok   ${name} already on the Worker`);
    }
  }
}

await main();
