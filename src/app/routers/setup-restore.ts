// oRPC `setup.restore`: set one removed setup item up again, the counterpart of `setup.remove`.
// Also the MCP `setup_restore` tool, the Web "Turn back on" button and `bun run setup email-otp`
// (signed CLI, so it works even when nobody can sign in). Rules from src/lib/setup-checklist.ts:
//   server   → the Worker restores it here (email codes back on, a D1 switch);
//   terminal → it needs secrets saved in the secrets store (Worker secrets, the MCP client secret), so
//              this returns the command for a person (or an agent with a terminal) to run.
import { setupItem } from "../../lib/setup-checklist";
import { setEmailOtpEnabled } from "../../lib/settings";
import { siteCommand } from "../../lib/setup-spec";
import { requestSite } from "../../lib/worker-site";
import { adminOf, os, runAdminAsync } from "../rpc";

export const setupRestore = os.setup.restore.handler(({ context, input }) =>
  runAdminAsync(async () => {
    const admin = adminOf(context);
    const item = setupItem(input.id);
    if (item.restoreVia === "terminal") {
      return {
        id: input.id,
        outcome: "terminal" as const,
        message: `${item.label} needs a terminal to set up again. ${item.restoreNote}`,
        // The target this Worker answers for: on staging the command says `--target staging`.
        command: item.command
          ? siteCommand(requestSite(context.request?.url, context.env), item.command)
          : null,
      };
    }
    const changed = await setEmailOtpEnabled(true, admin.email, admin.meta, context.audit);
    return {
      id: input.id,
      outcome: changed ? ("restored" as const) : ("already" as const),
      message: changed
        ? "Email sign-in codes are back on: /sign-in shows the email form again."
        : "Email sign-in codes are already on: nothing to do.",
      command: null,
    };
  }),
);
