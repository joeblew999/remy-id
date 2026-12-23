// `bun run setup email-otp`: turns 6-digit email sign-in codes back on through the signed oRPC
// client (oRPC `setup.restore`, the same procedure as the Web "Turn back on" button and the
// `setup_restore` MCP tool). It needs no browser session, so a Web lockout (email codes off and no
// working Google/Apple sign-in for an admin) is always recoverable from a terminal.
// Turning them off: `bun run setup email-otp -- --remove` (cli/setup-remove.ts → setup.remove).
import { removeCommand } from "../src/lib/setup-checklist";
import { adminRpc, remyIdOrigin, say } from "./_lib";

export async function setupEmailOtp() {
  const rpc = adminRpc();
  const result = await rpc.setup.restore({ id: "email-otp" });
  say(`\n${result.outcome === "restored" ? "ok  " : "--  "} ${result.message}`);
  const status = await rpc.setup.status({});
  const row = status.readiness.find((r) => r.id === "email-otp");
  if (row) {
    say(`ok   live ${remyIdOrigin()}: ${row.label} — ${row.status} (${row.detail})`);
  }
  say(
    `\nTurn it off again with: ${removeCommand("email-otp") ?? "bun run setup email-otp -- --remove"}`,
  );
}
