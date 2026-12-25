// `bun run admin <area> <action> [args]` — the admin CLI, aligned with the Web admin (/admin/*) and MCP.
// Every command calls the same typed oRPC procedure as the Web page (cli/admin-commands.ts) with the
// same staff check; capabilities, labels and status words come from src/lib/admin-catalog.ts.
//
//   bun run admin                                   # help, generated from the capability table
//   bun run admin login [--no-browser]              # sign in as yourself, in the browser (OIDC)
//   bun run admin clients list [--json]
//   bun run admin audit list --outcome failure --url http://localhost:5174
//
// Target: --url, else REMY_ID_URL, else the target the runner picked (production, or
// `bun run admin -- … --target staging`; cli/target.ts).
//
// Who the commands act as (cli/_lib.ts adminAuth): the person signed in with `login`, through Remy
// ID's own OpenID Connect with the target's command-line client (`<worker>-cli`, setup item `cli`;
// cli/sign-in.ts): their own staff scopes, named in the audit log. Their tokens stay in the sign-in
// file, `.remy-id/<target>.sign-in.json` beside the instance file (0600), and are refreshed as
// needed. Without a sign-in, requests are signed with the target's BETTER_AUTH_SECRET, which the
// runner hands over from the secrets store (src/lib/admin-signature.ts), and act as the first
// ADMIN_EMAILS entry: that path is for automation (the walk before the client exists, CI).
import { ADMIN_AREAS, ADMIN_CAPABILITIES } from "../src/lib/admin-catalog";
import { capabilityAccess } from "../src/lib/capability-access";
import { DEPLOY_TARGET_NAMES } from "../src/lib/deploy-targets";
import { rpcAccessProblem, rpcErrorMessage } from "../src/lib/rpc-errors";
import { cliClientId } from "../src/lib/setup-spec";
import {
  LOGIN_COMMAND,
  adminAuth,
  adminRpc,
  cliSignInFile,
  cliTarget,
  openUrl,
  remyIdOrigin,
  requireAnswerable,
  say,
  stop,
  targetCmd,
  targetRpc,
} from "./_lib";
import { ADMIN_CLI_ACTIONS, isUsageError } from "./admin-commands";
import { shownPath } from "./env-store";
import { SIGN_IN_TIMEOUT_MS, loginWithBrowser, revokeToken } from "./sign-in";
import { forgetSignIn, readSignIn, saveSignIn } from "./sign-in-store";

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

function printHelp() {
  say("Remy ID admin CLI — same capabilities, labels and data as the Web admin and MCP.");
  say(
    `Target: ${origin}  (bun run admin -- … --target <name> for another environment: ${DEPLOY_TARGET_NAMES.join(", ")}; --url for a local dev server)\n`,
  );
  say("Sign-in:");
  say(`  ${LOGIN_COMMAND} [--no-browser] [--port <n>] [--timeout <minutes>]`);
  say(
    "      Sign in as yourself in the browser, as on the web (staff only). The commands then act",
  );
  say("      as you, with your own staff permissions, and the audit log names you.");
  say("  bun run admin whoami");
  say("      Show who the commands act as");
  say("  bun run admin logout");
  say("      Sign out of the command line on this target (the sign-in is revoked and forgotten)");
  say(
    "  Without a sign-in, commands are signed with the target's BETTER_AUTH_SECRET and act as the first ADMIN_EMAILS entry (for automation).\n",
  );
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

function flagValue(name: string): string | undefined {
  return flags.get(name)?.at(-1);
}

/** `--port <n>`: a fixed loopback port (to forward over SSH), else any free one. */
function loginPort(): number {
  const raw = flagValue("port");
  if (raw === undefined) {
    return 0;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    stop(`--port must be a port number from 1024 to 65535 (got ${raw}).`);
  }
  return port;
}

/** `--timeout <minutes>`: how long to wait for the browser (default 5). */
function loginTimeout(): number {
  const raw = flagValue("timeout");
  if (raw === undefined) {
    return SIGN_IN_TIMEOUT_MS;
  }
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60) {
    stop(`--timeout must be a number of minutes from 1 to 60 (got ${raw}).`);
  }
  return minutes * 60_000;
}

/**
 * `login`: the loopback sign-in (cli/sign-in.ts) with the target's command-line client. With no
 * terminal it waits only when `--no-browser` says to (it prints the address to open), so an
 * unattended run never hangs on a person.
 */
async function login() {
  const clientId = cliClientId(cliTarget());
  const noBrowser = flags.has("no-browser");
  if (!noBrowser) {
    requireAnswerable("Sign in in the browser", "--no-browser (prints the address and waits)");
  }
  process.stderr.write(`→ ${origin}\n`);
  // Ask first whether the target has its command-line client: a browser sent to an unknown client
  // would never come back to the loopback listener.
  const status = await targetRpc(origin)
    .setup.status({})
    .catch(() => null);
  const row = status?.readiness.find((check) => check.id === "cli");
  if (row?.status === "missing") {
    stop(
      `${origin} has no command-line sign-in yet (${clientId}). Set it up with: ${targetCmd("bun run setup cli")}`,
    );
  }
  if (row && row.status !== "ok") {
    say(`warn ${row.detail}`);
  }
  const tokens = await loginWithBrowser({
    origin,
    clientId,
    port: loginPort(),
    timeoutMs: loginTimeout(),
    fetch,
    open: (url) => {
      if (noBrowser) {
        say(`     [OPEN]   Sign in to Remy ID: ${url}`);
        say("     Waiting for the sign-in (Ctrl+C to stop)...");
        return;
      }
      openUrl(url, "Sign in to Remy ID");
      say("     Waiting for the sign-in in your browser (Ctrl+C to stop)...");
    },
  }).catch((error: unknown) => stop(error instanceof Error ? error.message : String(error)));
  const file = cliSignInFile();
  const signIn = {
    clientId,
    email: "",
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    savedAt: Date.now(),
  };
  saveSignIn(file, origin, signIn);
  const me = await adminRpc(origin)
    .account.me({})
    .catch((error: unknown) =>
      stop(`Signed in, but ${origin} didn't say who you are: ${rpcErrorMessage(error)}`),
    );
  const email = me.actingAs ?? "";
  saveSignIn(file, origin, { ...(readSignIn(file, origin) ?? signIn), email });
  say(
    `ok   signed in to ${origin} as ${email || "you"} (kept in ${shownPath(file)}, readable by you only)`,
  );
  if (me.scopes.length === 0) {
    say(
      `warn ${email || "this account"} is not staff on ${origin}: the admin commands will be refused. Ask a member of staff to add you (bun run admin staff add <email>).`,
    );
  }
}

async function whoami() {
  const auth = adminAuth(origin);
  if (auth.kind === "none") {
    stop(`Not signed in to ${origin}. Run: ${targetCmd(LOGIN_COMMAND)}`);
  }
  const me = await adminRpc(origin)
    .account.me({})
    .catch((error: unknown) =>
      stop(`Could not ask ${origin} who you are: ${rpcErrorMessage(error)}`),
    );
  if (auth.kind === "person") {
    say(
      `${me.actingAs ?? auth.email} on ${origin}: signed in to the command line${me.scopes.length > 0 ? `, staff (${me.scopes.length} permissions)` : ", not staff (the admin commands are refused)"}`,
    );
    return;
  }
  say(
    `No sign-in on ${origin}: requests are signed with BETTER_AUTH_SECRET and act as ${me.actingAs ?? "the first ADMIN_EMAILS entry"} (${me.scopes.length} permissions). Sign in as yourself with: ${targetCmd(LOGIN_COMMAND)}`,
  );
}

async function logout() {
  const file = cliSignInFile();
  const signIn = readSignIn(file, origin);
  if (!signIn) {
    say(`ok   not signed in to ${origin}: nothing to sign out of`);
    return;
  }
  // Revoke the access token, then the refresh token (which takes its tokens with it), then forget
  // both. Best effort: the file goes whatever Remy ID answers.
  await revokeToken(origin, signIn.clientId, signIn.accessToken, "access_token", fetch);
  if (signIn.refreshToken) {
    await revokeToken(origin, signIn.clientId, signIn.refreshToken, "refresh_token", fetch);
  }
  forgetSignIn(file, origin);
  say(`ok   signed out of ${origin}${signIn.email ? ` (${signIn.email})` : ""}`);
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
  const rpc = adminRpc(origin);
  try {
    await command.run({ rpc, args, flags, json: flags.has("json"), print: say });
  } catch (error) {
    if (isUsageError(error)) {
      stop(error.message);
    }
    const problem = rpcAccessProblem(error);
    if (problem === "signed_out") {
      stop(`Not signed in to ${origin}. Run: ${targetCmd(LOGIN_COMMAND)}`);
    }
    stop(rpcErrorMessage(error));
  }
}

await main();
