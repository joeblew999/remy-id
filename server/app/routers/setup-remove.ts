// oRPC `setup.remove`: undo one setup item.
import { setupItem, removeCommand } from "../../lib/setup/setup-checklist";
import { setEmailOtpEnabled } from "../../lib/setup/settings";
import { deleteMcpClient } from "../../lib/setup/setup-mcp";
import { removalGuide, toNumberedSteps } from "../../lib/setup/setup-providers";
import { REMY_ID_MCP_CLIENT_ID, readStringProp, siteCommand } from "../../lib/setup/setup-spec";
import { requestSite } from "../../lib/setup/worker-site";
import { adminOf, os, runAdminAsync } from "../rpc";

export const setupRemove = os.setup.remove.handler(({ context, input }) =>
  runAdminAsync(async () => {
    const admin = adminOf(context);
    const item = setupItem(input.id);
    const site = requestSite(context.request?.url, context.env);
    const remove = removeCommand(input.id);
    const command = remove ? siteCommand(site, remove) : null;
    const itemCommand = item.command ? siteCommand(site, item.command) : null;
    if (item.removeVia === "none") {
      return {
        id: input.id,
        outcome: "refused" as const,
        message: item.removeNote,
        command,
        steps: [],
      };
    }
    if (item.removeVia === "terminal") {
      const clientId =
        input.id === "google" || input.id === "apple"
          ? readStringProp(context.env, item.removeKeys[0])
          : null;
      const steps = toNumberedSteps(removalGuide(site, input.id, { clientId }));
      const consolePart =
        steps.length > 0
          ? " Do the browser steps in the provider's console (a person or an agent signed in there), then run the command; it walks the same steps for anyone at a terminal."
          : "";
      return {
        id: input.id,
        outcome: "terminal" as const,
        message: `${item.label} lives in Worker secrets and the secrets store, which only an admin's terminal can change. ${item.removeNote}${consolePart}`,
        command,
        steps,
      };
    }
    if (input.id === "email-otp") {
      const turnedOff = await setEmailOtpEnabled(false, admin.email, admin.meta, context.audit);
      return {
        id: input.id,
        outcome: turnedOff ? ("removed" as const) : ("absent" as const),
        message: turnedOff
          ? `Email sign-in codes are off: /sign-in hides the email form and the Worker rejects code requests. Turn them back on with setup.restore (Web: ${item.restoreLabel} · terminal: ${itemCommand} · MCP: setup_restore).`
          : `Email sign-in codes are already off: nothing to remove. Turn them back on with ${itemCommand}.`,
        command,
        steps: [],
      };
    }
    const removed = await deleteMcpClient(admin.email, admin.meta, context.audit);
    return {
      id: input.id,
      outcome: removed ? ("removed" as const) : ("absent" as const),
      message: removed
        ? `Deleted ${REMY_ID_MCP_CLIENT_ID} with its consents and tokens. A copy of its old ID and secret in the secrets store (MCP_CLIENT_ID, MCP_CLIENT_SECRET), if an older setup left one, stays until \`${command}\` runs in a terminal.`
        : `${REMY_ID_MCP_CLIENT_ID} is not registered: nothing to remove.`,
      command,
      steps: [],
    };
  }),
);
