// Setup item `cli` from a terminal (plans/product.md stage 8): the target's command-line client
// (`<worker>-cli`), with which `bun run admin login` signs a person in (cli/sign-in.ts). The Worker
// registers and deletes it itself (src/lib/setup-cli.ts), through setup.restore and setup.remove,
// the same as the Web buttons and the setup_restore / setup_remove MCP tools; this side adds the
// one local piece, the sign-in file beside the instance file, which a remove deletes too.
import { removeCommand } from "../src/lib/setup-checklist";
import { cliClientId } from "../src/lib/setup-spec";
import {
  LOGIN_COMMAND,
  adminRpc,
  cliSignInFile,
  cliTarget,
  remyIdOrigin,
  say,
  targetCmd,
} from "./_lib";
import { shownPath } from "./env-store";
import { forgetSignIn, readSignIns } from "./sign-in-store";

/** `bun run setup cli`: registers (or repairs) the command-line client, then says how to sign in. */
export async function setupCli() {
  const rpc = adminRpc();
  const clientId = cliClientId(cliTarget());
  say(`\nCommand-line sign-in client ${clientId} on ${remyIdOrigin()}`);
  const result = await rpc.setup.restore({ id: "cli" });
  say(`${result.outcome === "restored" ? "ok  " : "--  "} ${result.message}`);
  const status = await rpc.setup.status({});
  const row = status.readiness.find((r) => r.id === "cli");
  if (row) {
    say(`ok   live ${remyIdOrigin()}: ${row.label} — ${row.status} (${row.detail})`);
  }
  say(`\nSign in as yourself (staff only): ${targetCmd(LOGIN_COMMAND)}`);
  say(
    `Remove it again with: ${targetCmd(removeCommand("cli") ?? "bun run setup cli -- --remove")}`,
  );
}

/**
 * The local half of removing `cli`: the sign-in file, whose tokens the Worker just revoked with the
 * client. Returns what it did, for the remove's report and the nothing-left check.
 */
export function forgetCliSignIns(): string {
  const file = cliSignInFile();
  const had = Object.keys(readSignIns(file)).length > 0;
  forgetSignIn(file, null);
  return had
    ? `ok   deleted ${shownPath(file)} (this computer's command-line sign-ins to ${cliTarget().name})`
    : `--   no command-line sign-in on this computer (${shownPath(file)})`;
}

/** What the nothing-left check reports for `cli` on this computer: null when nothing is left. */
export function cliSignInLeft(): string | null {
  const file = cliSignInFile();
  return Object.keys(readSignIns(file)).length > 0
    ? `a command-line sign-in is still kept in ${shownPath(file)}`
    : null;
}
