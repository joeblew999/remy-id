// `bun run setup:google`: interactive Google OAuth setup via fnox + NodeWarden + Void secrets.
// No secrets are passed as CLI args or printed.
// - If GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET already exist in NodeWarden (Projects/remy-id),
//   syncs them straight to the Worker (pass `--sync` to force overwrite).
// - Otherwise opens Google Cloud Console to create a dedicated OAuth Web client,
//   copies the primary redirect URI to the clipboard, prompts securely on stdin (secret masked),
//   stores both in NodeWarden (Projects/remy-id), and pipes them to `void secret put`.
const root = `${import.meta.dir}/..`;
const FOLDER = "Projects/remy-id";
const REMY_ID_HOST = "remy-id.ubuntusoftware.net";
const WORKERS_HOST = "remy-id.gedw99.workers.dev";
const ORIGINS = [`https://${REMY_ID_HOST}`, `https://${WORKERS_HOST}`];
const REDIRECT_URIS = ORIGINS.map((o) => `${o}/api/auth/callback/google`);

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
  const cleanEnv = { ...process.env, VAULT_VALUE: value, FNOX_NON_INTERACTIVE: "1" };
  const proc = Bun.spawn(["mise", "run", "vault:set", name, "--folder", FOLDER], {
    cwd: root,
    env: cleanEnv,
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

function readLine(label: string, hidden = false): string {
  const script = hidden
    ? `printf '%s' "$PROMPT" > /dev/tty; stty -echo < /dev/tty; IFS= read -r val < /dev/tty; stty echo < /dev/tty; printf '\\n' > /dev/tty; printf '%s' "$val"`
    : `printf '%s' "$PROMPT" > /dev/tty; IFS= read -r val < /dev/tty; printf '%s' "$val"`;
  const done = Bun.spawnSync(["sh", "-c", script], {
    env: { ...process.env, PROMPT: label },
    stdin: "inherit",
    stderr: "inherit",
  });
  if (done.exitCode !== 0) {
    stop("Cancelled while reading input.");
  }
  return done.stdout.toString().trim();
}

function copyToClipboard(text: string): boolean {
  if (process.platform !== "darwin") {
    return false;
  }
  const res = run(["pbcopy"], text);
  return res.ok;
}

function detectClientTarget(): { url: string; note: string } {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() ?? "";
  const match = clientId.match(/^(\d+)-/);
  if (match) {
    const projectNum = match[1];
    return {
      url: `https://console.cloud.google.com/auth/clients/${encodeURIComponent(clientId)}?project=${encodeURIComponent(projectNum)}`,
      note: `existing client in project ${projectNum}`,
    };
  }
  return {
    url: "https://console.cloud.google.com/auth/clients/create",
    note: "create a new dedicated Remy ID Web OAuth client",
  };
}

function openCredentialsConsole() {
  const { url, note } = detectClientTarget();
  console.log(`info ${note}`);
  if (process.platform === "darwin") {
    const res = run(["open", url]);
    if (res.ok) {
      console.log(`ok   opened Google Cloud Console (${note})`);
      return;
    }
  }
  console.log(`open ${url}`);
}

function printOAuthUrls(copyPrimary: boolean, openBrowser: boolean) {
  console.log("\nGoogle Cloud OAuth 2.0 Web client URLs:");
  console.log("  Authorized JavaScript origins:");
  for (const origin of ORIGINS) {
    console.log(`    ${origin}`);
  }
  console.log("  Authorized redirect URIs:");
  for (const uri of REDIRECT_URIS) {
    console.log(`    ${uri}`);
  }
  if (copyPrimary && copyToClipboard(REDIRECT_URIS[0])) {
    console.log(`\nok   copied primary redirect URI to clipboard: ${REDIRECT_URIS[0]}`);
  }
  if (openBrowser) {
    openCredentialsConsole();
  }
  console.log("");
}

async function main() {
  const forceSync = process.argv.includes("--sync");
  const openOnly = process.argv.includes("--open") || process.argv.includes("--uris");
  if (openOnly) {
    printOAuthUrls(true, process.argv.includes("--open"));
    return;
  }

  const onWorker = workerSecretNames();

  let clientId = process.env.GOOGLE_CLIENT_ID?.trim() || "";
  let clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || "";
  const hasIdOnWorker = /\bGOOGLE_CLIENT_ID\b/.test(onWorker);
  const hasSecretOnWorker = /\bGOOGLE_CLIENT_SECRET\b/.test(onWorker);

  if (clientId && clientSecret && hasIdOnWorker && hasSecretOnWorker && !forceSync) {
    console.log("ok   GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET already in NodeWarden and on the Worker");
    printOAuthUrls(true, false);
    console.log("Tip: run `bun run setup:google:open` to open Google Cloud Console directly.");
    return;
  }

  if (!clientId || !clientSecret) {
    printOAuthUrls(true, true);

    if (!clientId) {
      clientId = readLine("Google Client ID: ", false);
    }
    if (!clientSecret) {
      clientSecret = readLine("Google Client Secret (hidden): ", true);
    }
    if (!clientId || !clientSecret) {
      stop("Both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required.");
    }

    await vaultSet("GOOGLE_CLIENT_ID", clientId);
    await vaultSet("GOOGLE_CLIENT_SECRET", clientSecret);
    console.log("ok   stored GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in NodeWarden");
  }

  if (!hasIdOnWorker || forceSync) {
    putSecret("GOOGLE_CLIENT_ID", clientId);
  } else {
    console.log("ok   GOOGLE_CLIENT_ID already on the Worker");
  }

  if (!hasSecretOnWorker || forceSync) {
    putSecret("GOOGLE_CLIENT_SECRET", clientSecret);
  } else {
    console.log("ok   GOOGLE_CLIENT_SECRET already on the Worker");
  }

  console.log("\nDone. Run `bun run smoke` to verify — /sign-in will now show Continue with Google.");
  printOAuthUrls(true, false);
}

await main();
