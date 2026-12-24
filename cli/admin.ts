// `bun run admin <area> <action> [args]` — the admin CLI, aligned with the Web admin (/admin/*) and MCP.
// Every command calls the same typed oRPC procedure as the Web page (cli/admin-commands.ts) with the
// same ADMIN_EMAILS check; capabilities, labels and status words come from src/lib/admin-catalog.ts.
//
//   bun run admin                                   # help, generated from the capability table
//   bun run admin login --email you@example.com     # email OTP → session cookie (same auth as the Web)
//   bun run admin clients list [--json]
//   bun run admin audit list --outcome failure --url http://localhost:5174
//
// Target: --url, else REMY_ID_URL, else the target the runner picked (production, or
// `bun run admin -- … --target staging`; cli/target.ts). Session cookies are stored per origin in
// REMY_ID_SESSION_FILE (default ~/.config/remy-id/cli-sessions.json, mode 600). REMY_ID_SESSION_COOKIE
// overrides the stored cookie (e.g. pasted from a signed-in browser when Turnstile blocks CLI OTP).
// With no session, requests are signed with the target's BETTER_AUTH_SECRET, which the runner hands
// over through the target's fnox profile (src/lib/admin-signature.ts), and run as the first
// ADMIN_EMAILS entry: no browser login needed, even where Turnstile blocks email codes.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ADMIN_AREAS, ADMIN_CAPABILITIES } from "../src/lib/admin-catalog";
import { capabilityAccess } from "../src/lib/capability-access";
import { DEPLOY_TARGET_NAMES } from "../src/lib/deploy-targets";
import { createRpcClient } from "../src/lib/rpc-client";
import { rpcAccessProblem, rpcErrorMessage } from "../src/lib/rpc-errors";
import { accessHeaders, cliVault, readLine, remyIdOrigin, say, stop } from "./_lib";
import { ADMIN_CLI_ACTIONS, isUsageError } from "./admin-commands";

const LOGIN_COMMAND = "bun run admin login --email <you@example.com>";

function parseArgv(argv: Array<string>) {
  const positionals: Array<string> = [];
  const flags = new Map<string, Array<string>>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const [rawName, inline] = arg.slice(2).split(/=(.*)/s, 2);
    const next = argv[i + 1];
    let value = inline;
    if (value === undefined) {
      value = next !== undefined && !next.startsWith("--") ? next : "true";
      if (value === next) {
        i++;
      }
    }
    flags.set(rawName, [...(flags.get(rawName) ?? []), value]);
  }
  return { positionals, flags };
}

const { positionals, flags } = parseArgv(process.argv.slice(2));
const baseUrl = (flags.get("url")?.at(-1) ?? remyIdOrigin()).replace(/\/$/, "");
const origin = new URL(baseUrl).origin;
const sessionFile =
  process.env.REMY_ID_SESSION_FILE ?? join(homedir(), ".config", "remy-id", "cli-sessions.json");

interface StoredSession {
  cookie: string;
  email: string;
  savedAt: number;
}

function readSessions(): Record<string, StoredSession> {
  if (!existsSync(sessionFile)) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(sessionFile, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return {};
    }
    const out: Record<string, StoredSession> = {};
    const entries: Array<[string, unknown]> = Object.entries(parsed);
    for (const [key, value] of entries) {
      if (
        typeof value === "object" &&
        value !== null &&
        "cookie" in value &&
        typeof value.cookie === "string" &&
        "email" in value &&
        typeof value.email === "string"
      ) {
        out[key] = {
          cookie: value.cookie,
          email: value.email,
          savedAt: "savedAt" in value ? Number(value.savedAt) : 0,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeSessions(sessions: Record<string, StoredSession>) {
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, `${JSON.stringify(sessions, null, 2)}\n`, { mode: 0o600 });
  chmodSync(sessionFile, 0o600);
}

function sessionCookie(): string | null {
  return process.env.REMY_ID_SESSION_COOKIE?.trim() || readSessions()[origin]?.cookie || null;
}

function printHelp() {
  say("Remy ID admin CLI — same capabilities, labels and data as the Web admin and MCP.");
  say(
    `Target: ${origin}  (bun run admin -- … --target <name> for another environment: ${DEPLOY_TARGET_NAMES.join(", ")}; --url for a local dev server)\n`,
  );
  say("Session:");
  say(`  ${LOGIN_COMMAND}`);
  say("      Sign in with a 6-digit email code (same session + ADMIN_EMAILS check as the Web)");
  say("  bun run admin whoami");
  say("      Show the signed-in account");
  say("  bun run admin logout");
  say("      Forget the stored session\n");
  for (const area of ADMIN_AREAS) {
    say(`${area.label} — ${area.description}`);
    for (const cap of ADMIN_CAPABILITIES.filter((c) => c.area === area.id)) {
      const tool = capabilityAccess(cap).mcp;
      const mcp = tool ? `  [MCP: ${tool}]` : "";
      say(`  ${cap.cli}${cap.args ? ` ${cap.args}` : ""}`);
      say(`      ${cap.label}${mcp}`);
    }
    say("");
  }
  say("Add --json to any command for the raw procedure output (same JSON as the MCP tools).");
}

async function postJson(path: string, body: unknown, cookie?: string): Promise<Response> {
  return fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : null) },
    body: JSON.stringify(body),
  });
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "message" in parsed) {
      return String(parsed.message);
    }
  } catch {
    // not JSON
  }
  return text || `HTTP ${res.status}`;
}

async function login() {
  process.stderr.write(`→ ${origin}\n`);
  const email = (
    flags.get("email")?.at(-1) ?? (await readLine("Email: ", false, "--email <you@example.com>"))
  )
    .trim()
    .toLowerCase();
  if (!email.includes("@")) {
    stop(`Usage: ${LOGIN_COMMAND} [--otp <code>] [--url <origin>]`);
  }
  let otp = flags.get("otp")?.at(-1)?.trim();
  if (!otp) {
    const sent = await postJson("/api/auth/email-otp/send-verification-otp", {
      email,
      type: "sign-in",
    });
    if (!sent.ok) {
      stop(
        `Could not send a sign-in code (${sent.status}): ${await errorText(sent)}\n` +
          "If Turnstile protects this deployment, sign in on the web and set REMY_ID_SESSION_COOKIE " +
          "(see plans/alignment.md D1).",
      );
    }
    say(`...  sent a 6-digit sign-in code to ${email}`);
    if (flags.has("send-only")) {
      say(`     finish with: bun run admin login --email ${email} --otp <code>`);
      return;
    }
    otp = (await readLine("6-digit code: ", false, "--otp <code> (after --send-only)")).trim();
  }
  const res = await postJson("/api/auth/sign-in/email-otp", { email, otp });
  if (!res.ok) {
    stop(`Sign-in failed (${res.status}): ${await errorText(res)}`);
  }
  const cookie = res.headers
    .getSetCookie()
    .map((line) => line.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
  if (!cookie) {
    stop("Sign-in succeeded but no session cookie was returned.");
  }
  writeSessions({ ...readSessions(), [origin]: { cookie, email, savedAt: Date.now() } });
  say(`ok   signed in to ${origin} as ${email} (session saved to ${sessionFile})`);
  await whoami();
}

/** The typed client this run uses: the stored session, else signed with BETTER_AUTH_SECRET. */
function adminClient() {
  const cookie = sessionCookie();
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  // The target's Access service token rides along when the vault has it (cli/_lib.ts).
  const access = accessHeaders(origin);
  return createRpcClient(
    origin,
    // A stored session is a cookie, so its writes carry Origin like a browser's (src/lib/access.ts).
    cookie
      ? { headers: { ...access, cookie, origin } }
      : secret
        ? { signWith: secret, headers: access }
        : { headers: access },
  );
}

async function whoami() {
  const me = await adminClient()
    .account.me({})
    .catch((error: unknown) =>
      stop(`Could not ask ${origin} who you are: ${rpcErrorMessage(error)}`),
    );
  if (me.signedIn && me.user) {
    say(
      `${me.user.email} on ${origin} — ${me.isAdmin ? "[Staff] in ADMIN_EMAILS" : "not in ADMIN_EMAILS"}`,
    );
    return;
  }
  if (me.scopes.length > 0) {
    say(
      `No session on ${origin}: requests are signed with BETTER_AUTH_SECRET and act as the first ADMIN_EMAILS entry (${me.scopes.length} scopes).`,
    );
    return;
  }
  stop(`Not signed in to ${origin}. Run: ${LOGIN_COMMAND}`);
}

async function logout() {
  const cookie = readSessions()[origin]?.cookie;
  if (cookie) {
    await postJson("/api/auth/sign-out", {}, cookie).catch(() => null);
  }
  const sessions = readSessions();
  delete sessions[origin];
  writeSessions(sessions);
  say(`ok   signed out of ${origin}`);
}

async function main() {
  const [area, action, ...args] = positionals;
  if (!area || area === "help" || flags.has("help")) {
    printHelp();
    return;
  }
  if (area === "login") {
    await login();
    return;
  }
  if (area === "logout") {
    await logout();
    return;
  }
  if (area === "whoami") {
    await whoami();
    return;
  }
  const command = ADMIN_CLI_ACTIONS[`${area} ${action ?? ""}`];
  if (!command) {
    printHelp();
    stop(`Unknown command: ${[area, action].filter(Boolean).join(" ")}`);
  }
  // Always say which deployment is being changed (stderr, so --json output stays clean).
  process.stderr.write(`→ ${origin}\n`);
  const rpc = adminClient();
  try {
    await command.run({ rpc, args, flags, json: flags.has("json"), print: say });
  } catch (error) {
    if (isUsageError(error)) {
      stop(error.message);
    }
    const problem = rpcAccessProblem(error);
    if (problem === "signed_out") {
      stop(
        `Not signed in to ${origin}. Run: ${LOGIN_COMMAND}, or put BETTER_AUTH_SECRET in ${cliVault().place} (bun run admin signs requests with it).`,
      );
    }
    stop(rpcErrorMessage(error));
  }
}

await main();
