// `bun run register:client`: registers or updates a first-party OAuth client on remy-id and hands
// the app its credentials. Calls oRPC `clients.register` signed with BETTER_AUTH_SECRET (from the
// secrets store, through the target runner; the same signed client as `bun run admin`). Remy ID:
// --issuer, else REMY_ID_URL, else the target the runner picked (`-- --target staging`;
// cli/target.ts). For day-to-day client admin (list/update/disable/staff-only/rotate) use
// `bun run admin clients …`, the same procedures.
//
// With REMY_ID_REGISTRATION_CREDENTIAL (a registration credential staff issued for this client id,
// `bun run admin clients issue-credential`), no BETTER_AUTH_SECRET is needed: it sends
// POST /api/clients with `Authorization: Bearer <credential>`, which can register or update that
// one client only (src/lib/registration-credentials.ts).
//
// Where the credentials go (the client secret exists only in this answer):
//   default             printed once, in a terminal (refused when stdout isn't one: use the next two)
//   --json              stdout carries only {client_id, client_secret, issuer, …}; progress on stderr
//   --out <file>        the same JSON in a file readable by you only (0600)
//   --target-folder F   our own sibling-repo sync, only when asked: NodeWarden folder F (the vault's
//   --target-dir D      `mise run vault:set`) and/or `void secret put` in the app's checkout at D
//
// Scopes, skipConsent and the staff-only policy are deliberately NOT sent: a new client gets the
// server defaults (REGISTER_CLIENT_DEFAULTS in src/contract/admin.ts) and an existing one keeps what an
// admin set (plans/alignment.md D2), so re-running this never re-opens a staff-only client.
import { chmodSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { INSTANCE } from "../src/lib/instance";
import { rpcErrorMessage } from "../src/lib/rpc-errors";
import { adminRpc, humanOutputToStderr, remyIdOrigin, repoRoot as root, say, stop } from "./_lib";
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

/** Our sibling-repo sync (--target-folder): one value into another app's NodeWarden folder. */
async function nodewardenSet(folder: string, name: string, value: string) {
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

/** What the app gets: its client and where Remy ID answers. */
interface Credentials {
  client_id: string;
  client_secret: string | null;
  issuer: string;
  redirect_uris: Array<string>;
  outcome: "created" | "updated" | "rotated";
}

/** Writes the credentials as JSON in a file readable by its owner only. */
function writeCredentials(path: string, creds: Credentials) {
  writeFileSync(path, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows keeps its own permissions.
  }
}

/** clients.register's answer as the two ways of calling it give it. */
interface Registered {
  clientId: string;
  clientSecret?: string | null;
  outcome: "created" | "updated" | "rotated";
}

/** The REST face's historical snake_case answer (src/app/rest-face.ts), or its `{ error }`. */
const RestAnswerSchema = z.object({
  client_id: z.string().optional(),
  client_secret: z.string().nullish(),
  rotated: z.boolean().optional(),
  error: z.string().optional(),
});

/** POST /api/clients with a registration credential: the REST face's historical snake_case answer. */
async function registerWithCredential(
  origin: string,
  credential: string,
  body: { clientId?: string; name: string; redirectUris: Array<string>; rotate: boolean },
): Promise<Registered> {
  const res = await fetch(`${origin}/api/clients`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }).catch((error: unknown) => stop(`POST ${origin}/api/clients failed: ${String(error)}`));
  const parsed = RestAnswerSchema.safeParse(await res.json().catch(() => null));
  const data = parsed.success ? parsed.data : {};
  if (!res.ok || !data.client_id) {
    stop(`POST ${origin}/api/clients answered ${res.status}: ${data.error ?? "no answer"}`);
  }
  return {
    clientId: data.client_id,
    clientSecret: data.client_secret ?? null,
    outcome: data.rotated ? "rotated" : res.status === 201 ? "created" : "updated",
  };
}

async function main() {
  const asJson = hasFlag("--json");
  if (asJson) {
    humanOutputToStderr();
  }
  const credential = process.env.REMY_ID_REGISTRATION_CREDENTIAL?.trim();
  if (!credential && !process.env.BETTER_AUTH_SECRET?.trim()) {
    stop(
      "Neither REMY_ID_REGISTRATION_CREDENTIAL nor BETTER_AUTH_SECRET is set. Ask the staff of this Remy ID for a registration credential, or run `bun run setup secrets` in remy-id first.",
    );
  }

  const clientId = flagValue("--client-id")?.trim();
  const name = flagValue("--name")?.trim() || clientId;
  const redirectPath = flagValue("--redirect-path")?.trim();
  const origin = (flagValue("--issuer")?.trim() || remyIdOrigin()).replace(/\/$/, "");
  const derivedRedirect =
    clientId && redirectPath
      ? `https://${clientId}.${await workersDomain()}${redirectPath.startsWith("/") ? "" : "/"}${redirectPath}`
      : undefined;
  const redirectUris = [...flagValues("--redirect"), ...(derivedRedirect ? [derivedRedirect] : [])];
  const targetFolder = flagValue("--target-folder")?.trim();
  const targetDirRaw = flagValue("--target-dir")?.trim();
  const targetDir = targetDirRaw ? resolve(root, targetDirRaw) : undefined;
  const outRaw = flagValue("--out")?.trim();
  const outFile = outRaw ? resolve(process.cwd(), outRaw) : undefined;
  const rotate = hasFlag("--rotate");

  if (!name || redirectUris.length === 0) {
    stop(
      "Usage: bun run register:client -- --client-id <id> --name <name> (--redirect <url> | --redirect-path </path>) [--json | --out <file>] [--rotate] [--target-folder Projects/<app>] [--target-dir ../<app>]",
    );
  }
  const synced = Boolean(targetFolder || targetDir);
  // Before anything changes: a new secret must have somewhere to go that isn't a log.
  if (!asJson && !outFile && !synced && process.stdout.isTTY !== true) {
    stop(
      "Output is not a terminal, so the client secret would land in a log. Pass --json (stdout carries only the credentials as JSON) or --out <file> (written readable by you only).",
    );
  }

  say(`Target: ${origin}`);
  const rpc = credential ? null : adminRpc(origin);
  const requestRegister = async (forceRotate: boolean): Promise<Credentials> => {
    const input = { ...(clientId ? { clientId } : null), name, redirectUris, rotate: forceRotate };
    const saved: Registered = rpc
      ? await rpc.clients
          .register(input)
          .catch((error: unknown) =>
            stop(`clients.register on ${origin} failed: ${rpcErrorMessage(error)}`),
          )
      : await registerWithCredential(origin, credential ?? "", input);
    return {
      client_id: saved.clientId,
      client_secret: saved.clientSecret ?? null,
      issuer: `${origin}/api/auth`,
      redirect_uris: redirectUris,
      outcome:
        saved.outcome === "rotated"
          ? "rotated"
          : saved.outcome === "updated"
            ? "updated"
            : "created",
    };
  };

  let result = await requestRegister(rotate);

  // If the client already exists in remy-id, make sure the target Worker actually has both secrets.
  if (result.outcome === "updated" && !result.client_secret && targetDir) {
    const present = hasWorkerSecrets(targetDir);
    if (!present.id || !present.secret) {
      say(`info ${result.client_id} already exists but Worker is missing secrets; rotating secret`);
      result = await requestRegister(true);
    } else {
      say(`ok   ${result.client_id} already registered and Worker already has both secrets`);
      return;
    }
  } else if (result.outcome === "updated" && !result.client_secret) {
    say(
      `ok   ${result.client_id} redirect URIs re-synced; scopes, consent and staff-only policy kept (pass --rotate to issue a new client secret)`,
    );
    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return;
  }

  const secret = result.client_secret;
  if (!secret) {
    stop("remy-id did not return a client_secret.");
  }

  if (targetFolder) {
    await nodewardenSet(targetFolder, "REMY_ID_CLIENT_ID", result.client_id);
    await nodewardenSet(targetFolder, "REMY_ID_CLIENT_SECRET", secret);
    say(`ok   stored REMY_ID_CLIENT_ID and REMY_ID_CLIENT_SECRET in NodeWarden (${targetFolder})`);
  }
  if (targetDir) {
    putSecret(targetDir, "REMY_ID_CLIENT_ID", result.client_id);
    putSecret(targetDir, "REMY_ID_CLIENT_SECRET", secret);
  }
  if (outFile) {
    writeCredentials(outFile, result);
    say(`ok   wrote ${result.client_id}'s credentials to ${outFile} (readable by you only)`);
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (!outFile && !synced) {
    say(
      `\nok   ${result.client_id} ${result.outcome}. Its credentials, shown once: put them in the app's own secrets now.`,
    );
    process.stdout.write(
      [
        `     REMY_ID_CLIENT_ID=${result.client_id}`,
        `     REMY_ID_CLIENT_SECRET=${secret}`,
        `     REMY_ID_ISSUER=${result.issuer}`,
        "",
      ].join("\n"),
    );
  }
}

await main();
