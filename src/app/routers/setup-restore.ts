// oRPC `setup.restore`: set one removed setup item up again, the counterpart of `setup.remove`.
import { setupItem } from "../../lib/setup/setup-checklist";
import { setEmailOtpEnabled } from "../../lib/setup/settings";
import { siteCommand } from "../../lib/setup/setup-spec";
import { requestSite } from "../../lib/setup/worker-site";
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
