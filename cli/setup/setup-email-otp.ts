// `bun run setup email-otp` and `bun run setup docs-try`: the items the Worker sets up again itself,
// through the signed oRPC client (oRPC `setup.restore`, the same procedure as the Web button and the
// `setup_restore` MCP tool). They need no browser session, so a Web lockout (email codes off and no
// working Google/Apple sign-in for an admin) is always recoverable from a terminal.
//   email-otp → turns 6-digit email sign-in codes back on;
//   docs-try  → registers the public client /docs/try signs in with (server/lib/docs-try.ts).
// Removing them: `bun run setup <item> -- --remove` (cli/setup-remove.ts → setup.remove).
import { removeCommand } from "../../server/lib/setup/setup-checklist";
import type { SetupItemId } from "../../server/lib/setup/setup-checklist";
import { adminRpc, remyIdOrigin, say, targetCmd } from "../lib/_lib";

/** setup.restore for an item the Worker restores itself, then its live checklist row. */
export async function restoreServerItem(id: SetupItemId) {
  const rpc = adminRpc();
  const result = await rpc.setup.restore({ id });
  say(`\n${result.outcome === "restored" ? "ok  " : "--  "} ${result.message}`);
  const status = await rpc.setup.status({});
  const row = status.readiness.find((r) => r.id === id);
  if (row) {
    say(`ok   live ${remyIdOrigin()}: ${row.label} — ${row.status} (${row.detail})`);
  }
  const remove = removeCommand(id);
  if (remove) {
    say(`\n${id === "email-otp" ? "Turn it off" : "Remove it"} again with: ${targetCmd(remove)}`);
  }
}

export async function setupEmailOtp() {
  await restoreServerItem("email-otp");
}
