// What the run commands and the proof share: the local Remy ID, and this app's registration in it.
import { join } from "node:path";

export const EXAMPLE = import.meta.dir;
export const REPO = join(EXAMPLE, "..", "..", "..");
/** `--staging`: real phones and https. The app is registered there with test sign-in on. */
export const STAGING = Bun.argv.includes("--staging");
export const ORIGIN = STAGING
  ? "https://remy-id-staging.ubuntusoftware.net"
  : "http://localhost:5174";

const APP_ID = "net.ubuntusoftware.remyid.example";
const CLIENT_ID = "remy-id-demo-app";

export function say(line: string) {
  void Bun.write(Bun.stdout, `${line}\n`);
}

export function fail(line: string): never {
  throw new Error(line);
}

export async function run(cmd: Array<string>, cwd = REPO) {
  const child = Bun.spawn(cmd, {
    cwd,
    env: {
      ...Bun.env,
      MAESTRO_CLI_NO_ANALYTICS: "1",
      MAESTRO_DISABLE_UPDATE_CHECK: "true",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { ok: (await child.exited) === 0, out: out + err };
}

/** Rows for the local database only, through the dev server: no secret needed. */
export async function sql(statement: string): Promise<void> {
  const explorer = `${ORIGIN}/cdn-cgi/local/explorer/api`;
  const listBody: unknown = await (await fetch(`${explorer}/d1/database`)).json();
  const list =
    typeof listBody === "object" && listBody !== null && "result" in listBody
      ? listBody.result
      : null;
  const db = Array.isArray(list)
    ? list.find(
        (entry: unknown): entry is { name?: unknown; uuid?: unknown } =>
          typeof entry === "object" && entry !== null && "name" in entry && entry.name === "DB",
      )
    : undefined;
  if (!db || typeof db.uuid !== "string") {
    throw new Error("No local D1 binding named DB.");
  }
  const res = await fetch(`${explorer}/d1/database/${db.uuid}/raw`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: statement }),
  });
  const outcome: unknown = await res.json();
  const failed =
    typeof outcome === "object" &&
    outcome !== null &&
    "success" in outcome &&
    outcome.success === false;
  if (!res.ok || failed) {
    const errors =
      typeof outcome === "object" &&
      outcome !== null &&
      "errors" in outcome &&
      Array.isArray(outcome.errors)
        ? outcome.errors
            .map((e: unknown) =>
              typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e),
            )
            .join("; ")
        : "";
    throw new Error(`Local D1: ${errors || res.status}`);
  }
}

/**
 * Starts `bunx vp dev --port 5174` when local Remy ID is not already listening, and returns a
 * cleanup function that stops it (no-op if it was already running or `--staging` is set).
 */
export async function ensureLocalRemyId(): Promise<() => void> {
  if (STAGING) {
    return () => {};
  }
  const existing = await fetch(`${ORIGIN}/health`).catch(() => null);
  if (existing?.ok) {
    return () => {};
  }
  say(`...  starting local Remy ID on ${ORIGIN}`);
  const child = Bun.spawn(["bunx", "vp", "dev", "--port", "5174"], {
    cwd: REPO,
    stdout: "ignore",
    stderr: "ignore",
  });
  const stop = () => {
    child.kill();
  };
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${ORIGIN}/health`).catch(() => null);
    if (res?.ok) {
      return stop;
    }
    await Bun.sleep(500);
  }
  stop();
  fail(`Local Remy ID did not answer at ${ORIGIN}/health within 30s.`);
}

/** Remy ID answers on this computer and knows this app: without both, no sign-in works. */
export async function readyRemyId() {
  const health = await fetch(`${ORIGIN}/health`).catch(() => null);
  if (STAGING) {
    if (!health?.ok) {
      fail(`Remy ID is not answering at ${ORIGIN}.`);
    }
    return;
  }
  if (!health?.ok) {
    fail(`Remy ID is not answering at ${ORIGIN}. In another terminal: bunx vp dev --port 5174`);
  }
  // What `bun run admin clients register --type native` stores.
  const now = Date.now();
  const app = {
    id: CLIENT_ID,
    clientId: CLIENT_ID,
    name: "Remy ID Capacitor example",
    applicationType: "native",
    tokenEndpointAuthMethod: "none",
    redirectUris: JSON.stringify([`${APP_ID}:/oauth/callback`]),
    scopes: JSON.stringify(["openid", "profile", "email", "offline_access"]),
    grantTypes: JSON.stringify([
      "authorization_code",
      "refresh_token",
      "urn:ietf:params:oauth:grant-type:token-exchange",
    ]),
    responseTypes: JSON.stringify(["code"]),
    requirePKCE: 1,
    enableEndSession: 1,
    skipConsent: 0,
    disabled: 0,
    createdAt: now,
    updatedAt: now,
  };
  const values = Object.values(app).map((value) =>
    typeof value === "number" ? value : `'${value}'`,
  );
  await sql(
    `INSERT INTO oauthClient (${Object.keys(app).join(", ")}) VALUES (${values.join(", ")}) ` +
      "ON CONFLICT (clientId) DO UPDATE SET redirectUris = excluded.redirectUris, grantTypes = excluded.grantTypes, disabled = 0",
  );
}
