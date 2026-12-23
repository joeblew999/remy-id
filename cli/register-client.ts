// `bun run register:client`: register or update a first-party OAuth client on remy-id
// without any copy-paste. Signs the request with BETTER_AUTH_SECRET (from fnox/NodeWarden),
// stores REMY_ID_CLIENT_ID and REMY_ID_CLIENT_SECRET into the target app's NodeWarden folder,
// and pipes both straight into `void secret put` on the target Worker. Never prints the secret.
// For day-to-day client admin (list/update/disable/staff-only/rotate) use `bun run admin clients …`,
// which goes through the same src/lib/clients.ts logic as this endpoint (plans/alignment.md).
// Scopes, skipConsent and the staff-only policy are deliberately NOT sent: a new client gets the
// server defaults (REGISTER_CLIENT_DEFAULTS in src/contract/admin.ts) and an existing one keeps what an
// admin set (plans/alignment.md D2), so re-running this never re-opens a staff-only client.
import { resolve } from "node:path";

const DEFAULT_ISSUER_HOST = "remy-id.ubuntusoftware.net";
const DEFAULT_ISSUER = `https://${DEFAULT_ISSUER_HOST}`;
const DEFAULT_WORKERS_DOMAIN = "gedw99.workers.dev";
const root = resolve(import.meta.dir, "..");

function stop(message: string): never {
  console.log(`\n${message}`);
  process.exit(1);
}

function flagValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function flagValues(flag: string): Array<string> {
  const out: Array<string> = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === flag && process.argv[i + 1]) {
      out.push(process.argv[i + 1]);
    }
  }
  return out;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function signBody(ts: string, rawBody: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${rawBody}`));
  return toBase64Url(new Uint8Array(sig));
}

async function vaultSet(folder: string, name: string, value: string) {
  const proc = Bun.spawn(["mise", "run", "vault:set", name, "--folder", folder], {
    cwd: root,
    env: { ...process.env, VAULT_VALUE: value },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const err = new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) {
    stop(`mise run vault:set ${name} --folder ${folder} failed:\n${(await err).trim()}`);
  }
}

function putSecret(targetDir: string, name: string, value: string) {
  const done = Bun.spawnSync(["bunx", "void", "secret", "put", name], {
    cwd: targetDir,
    env: process.env,
    stdin: new TextEncoder().encode(value),
  });
  if (done.exitCode !== 0) {
    stop(
      `void secret put ${name} failed in ${targetDir}:\n${done.stderr.toString().trim()}${done.stdout.toString().trim()}`,
    );
  }
  console.log(`ok   ${name} put on the Worker`);
}

function hasWorkerSecrets(targetDir: string): { id: boolean; secret: boolean } {
  const done = Bun.spawnSync(["bunx", "void", "secret", "list"], {
    cwd: targetDir,
    env: process.env,
    stdin: "ignore",
  });
  if (done.exitCode !== 0) {
    return { id: false, secret: false };
  }
  const out = done.stdout.toString();
  return {
    id: /\bREMY_ID_CLIENT_ID\b/.test(out),
    secret: /\bREMY_ID_CLIENT_SECRET\b/.test(out),
  };
}

async function main() {
  const authSecret = process.env.BETTER_AUTH_SECRET?.trim();
  if (!authSecret) {
    stop("BETTER_AUTH_SECRET is missing. Run `bun run setup:secrets` in remy-id first.");
  }

  const clientId = flagValue("--client-id")?.trim();
  const name = flagValue("--name")?.trim() || clientId;
  const redirectPath = flagValue("--redirect-path")?.trim();
  const issuer = (flagValue("--issuer")?.trim() || DEFAULT_ISSUER).replace(/\/$/, "");
  const derivedRedirect =
    clientId && redirectPath
      ? `https://${clientId}.${DEFAULT_WORKERS_DOMAIN}${redirectPath.startsWith("/") ? "" : "/"}${redirectPath}`
      : undefined;
  const redirectUris = [...flagValues("--redirect"), ...(derivedRedirect ? [derivedRedirect] : [])];
  const targetFolder = flagValue("--target-folder")?.trim();
  const targetDirRaw = flagValue("--target-dir")?.trim();
  const targetDir = targetDirRaw ? resolve(root, targetDirRaw) : undefined;
  const rotate = hasFlag("--rotate");

  if (!name || redirectUris.length === 0) {
    stop(
      "Usage: bun run register:client -- --client-id <id> --name <name> (--redirect <url> | --redirect-path </path>) [--target-folder Projects/<app>] [--target-dir ../<app>] [--rotate]",
    );
  }

  const requestRegister = async (forceRotate: boolean) => {
    const body = JSON.stringify({
      ...(clientId ? { clientId } : {}),
      name,
      redirectUris,
      rotate: forceRotate,
    });
    const ts = String(Date.now());
    const sig = await signBody(ts, body, authSecret);
    const res = await fetch(`${issuer}/api/clients`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-remy-admin-ts": ts,
        "x-remy-admin-sig": sig,
      },
      body,
    });
    if (!res.ok) {
      stop(`POST ${issuer}/api/clients returned ${res.status}:\n${await res.text()}`);
    }
    return (await res.json()) as {
      client_id: string;
      client_secret: string | null;
      already_exists?: boolean;
      rotated?: boolean;
    };
  };

  let result = await requestRegister(rotate);

  // If the client already exists in remy-id, make sure the target Worker actually has both secrets.
  if (result.already_exists && !result.client_secret && targetDir) {
    const present = hasWorkerSecrets(targetDir);
    if (!present.id || !present.secret) {
      console.log(
        `info ${result.client_id} already exists but Worker is missing secrets; rotating secret`,
      );
      result = await requestRegister(true);
    } else {
      console.log(
        `ok   ${result.client_id} already registered and Worker already has both secrets`,
      );
      return;
    }
  } else if (result.already_exists && !result.client_secret) {
    console.log(
      `ok   ${result.client_id} redirect URIs re-synced; scopes, consent and staff-only policy kept (pass --rotate to issue a new client secret)`,
    );
    return;
  }

  if (!result.client_secret) {
    stop("remy-id did not return a client_secret.");
  }

  if (targetFolder) {
    await vaultSet(targetFolder, "REMY_ID_CLIENT_ID", result.client_id);
    await vaultSet(targetFolder, "REMY_ID_CLIENT_SECRET", result.client_secret);
    console.log(
      `ok   stored REMY_ID_CLIENT_ID and REMY_ID_CLIENT_SECRET in NodeWarden (${targetFolder})`,
    );
  }

  if (targetDir) {
    putSecret(targetDir, "REMY_ID_CLIENT_ID", result.client_id);
    putSecret(targetDir, "REMY_ID_CLIENT_SECRET", result.client_secret);
  }
}

await main();
