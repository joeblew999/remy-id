// oRPC `setup.remove`: undo one setup item so admins and agents can prove the wizard works again.
// Also the MCP `setup_remove` tool. Same rules as `bun run setup <item> -- --remove` (cli/setup.ts),
// all read from src/lib/setup-checklist.ts:
//   server   → the Worker removes it here: email codes off (a D1 switch; setup.restore turns them
//              back on), the MCP connector client or the command line's sign-in client in D1, or
//              the /docs/try page's public client (setup.restore registers it again);
//   terminal → Worker secrets + the secrets store: only an admin's terminal can change them, so this
//              returns the command for a person (or an agent with a terminal) to run, plus the
//              provider-console steps (src/lib/setup-providers.ts removalGuide) for google/apple;
//   none     → refused with the reason (no item uses it today).
import { deleteDocsTryClient } from "../../lib/docs-try";
import { setupItem, removeCommand } from "../../lib/setup-checklist";
import { setEmailOtpEnabled } from "../../lib/settings";
import { deleteCliClient } from "../../lib/setup-cli";
import { deleteMcpClient } from "../../lib/setup-mcp";
import { removalGuide, toNumberedSteps } from "../../lib/setup-providers";
import {
  DOCS_TRY_CLIENT_ID,
  DOCS_TRY_PATH,
  REMY_ID_MCP_CLIENT_ID,
  cliClientId,
  readStringProp,
  siteCommand,
} from "../../lib/setup-spec";
import { requestSite } from "../../lib/worker-site";
import { adminOf, os, runAdminAsync } from "../rpc";

export const setupRemove = os.setup.remove.handler(({ context, input }) =>
  runAdminAsync(async () => {
    const admin = adminOf(context);
    const item = setupItem(input.id);
    // The target this Worker answers for: on staging the terminal commands say `--target staging`.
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
      // The client ID is public (every Google sign-in URL carries it); it tells the person or
      // agent which client to delete. Never the secret, and never read for other items (for
      // core-secrets the first key IS the secret).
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
    if (input.id === "docs-try") {
      const removed = await deleteDocsTryClient(admin.email, admin.meta, context.audit);
      return {
        id: input.id,
        outcome: removed ? ("removed" as const) : ("absent" as const),
        message: removed
          ? `Deleted ${DOCS_TRY_CLIENT_ID} with its consents and tokens: ${DOCS_TRY_PATH} now says it isn't set up. Set it up again with setup.restore (Web: ${item.restoreLabel} · terminal: ${itemCommand} · MCP: setup_restore).`
          : `${DOCS_TRY_CLIENT_ID} is not registered: nothing to remove.`,
        command,
        steps: [],
      };
    }
    if (input.id === "cli") {
      const clientId = cliClientId(site.target);
      const removed = await deleteCliClient(site, admin.email, admin.meta, context.audit);
      return {
        id: input.id,
        outcome: removed ? ("removed" as const) : ("absent" as const),
        message: removed
          ? `Deleted ${clientId} with its consents and tokens: everyone signed in with \`${siteCommand(site, "bun run admin login")}\` is signed out. Set it up again with setup.restore (Web: ${item.restoreLabel} · terminal: ${itemCommand} · MCP: setup_restore).`
          : `${clientId} is not registered: nothing to remove.`,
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
