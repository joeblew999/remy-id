// `bun run register:client`: register or update a first-party OAuth client on remy-id
// without any copy-paste. Calls oRPC `clients.register` signed with BETTER_AUTH_SECRET (from
// fnox/NodeWarden; the same signed client as `bun run admin`), stores REMY_ID_CLIENT_ID and
// REMY_ID_CLIENT_SECRET into the target app's NodeWarden folder, and pipes both straight into
// `void secret put` on the target Worker. Never prints the secret. Remy ID: --issuer, else
// REMY_ID_URL, else the target the runner picked (`-- --target staging`; cli/target.ts). For
// day-to-day client admin (list/update/disable/staff-only/rotate) use `bun run admin clients …`,
// the same procedures.
// Scopes, skipConsent and the staff-only policy are deliberately NOT sent: a new client gets the
// server defaults (REGISTER_CLIENT_DEFAULTS in src/contract/admin.ts) and an existing one keeps what an
// admin set (plans/alignment.md D2), so re-running this never re-opens a staff-only client.
import { resolve } from "node:path";
import { INSTANCE } from "../src/lib/instance";
import { rpcErrorMessage } from "../src/lib/rpc-errors";
import { adminRpc, remyIdOrigin, repoRoot as root, say, stop } from "./_lib";
import { cloudflareApi } from "./cloudflare-api";
import { findWorkersDevSubdomain } from "./environment";

/**
 * The app's own workers.dev domain (the same Cloudflare account as Remy ID): the instance's
 * workers.dev subdomain (remy-id.instance.json), else the one Cloudflare says the account has.
 */
async function workersDomain(): Promise<string> {
  const api = INSTANCE.workersDevSubdomain ? null : cloudflareApi();
  const subdomain =
    INSTANCE.workersDevSubdomain ?? (api ? await findWorkersDevSubdomain(api) : null);
  if (!subdomain) {
    stop(
      "--redirect-path needs the account's workers.dev subdomain: set workersDevSubdomain in remy-id.instance.json (or give the whole address with --redirect <url>).",
    );
  }
  return `${subdomain}.workers.dev`;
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
  say(`ok   ${name} put on the Worker`);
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
  if (!process.env.BETTER_AUTH_SECRET?.trim()) {
    stop("BETTER_AUTH_SECRET is missing. Run `bun run setup:secrets` in remy-id first.");
  }

  const clientId = flagValue("--client-id")?.trim();
  const name = flagValue("--name")?.trim() || clientId;
  const redirectPath = flagValue("--redirect-path")?.trim();
  const issuer = (flagValue("--issuer")?.trim() || remyIdOrigin()).replace(/\/$/, "");
  const derivedRedirect =
    clientId && redirectPath
      ? `https://${clientId}.${await workersDomain()}${redirectPath.startsWith("/") ? "" : "/"}${redirectPath}`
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

  say(`Target: ${issuer}`);
  const rpc = adminRpc(issuer);
  const requestRegister = async (forceRotate: boolean) => {
    const saved = await rpc.clients
      .register({
        ...(clientId ? { clientId } : null),
        name,
        redirectUris,
        rotate: forceRotate,
      })
      .catch((error: unknown) =>
        stop(`clients.register on ${issuer} failed: ${rpcErrorMessage(error)}`),
      );
    return {
      client_id: saved.clientId,
      client_secret: saved.clientSecret,
      already_exists: saved.outcome === "updated",
      rotated: saved.outcome === "rotated",
    };
  };

  let result = await requestRegister(rotate);

  // If the client already exists in remy-id, make sure the target Worker actually has both secrets.
  if (result.already_exists && !result.client_secret && targetDir) {
    const present = hasWorkerSecrets(targetDir);
    if (!present.id || !present.secret) {
      say(`info ${result.client_id} already exists but Worker is missing secrets; rotating secret`);
      result = await requestRegister(true);
    } else {
      say(`ok   ${result.client_id} already registered and Worker already has both secrets`);
      return;
    }
  } else if (result.already_exists && !result.client_secret) {
    say(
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
    say(`ok   stored REMY_ID_CLIENT_ID and REMY_ID_CLIENT_SECRET in NodeWarden (${targetFolder})`);
  }

  if (targetDir) {
    putSecret(targetDir, "REMY_ID_CLIENT_ID", result.client_id);
    putSecret(targetDir, "REMY_ID_CLIENT_SECRET", result.client_secret);
  }
}

await main();
