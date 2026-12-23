// `bun run setup <item> -- --remove` and `bun run setup mcp`: the terminal half of setup items.
// Removal rules come from src/lib/setup-checklist.ts (the same ones the Web Remove buttons and the
// `setup_remove` MCP tool follow). Admin calls go through the signed oRPC client (adminRpc), so
// they hit exactly the procedures the Web and MCP use. Never prints secret values.
// Removal undoes the provider side too, so the wizard can be tested from a clean slate:
//   google    → walks the console step (delete the OAuth client), then asks Google until it refuses
//               the client (authorize + token probes) before the secrets go;
//   apple     → walks the console steps (remove the Services ID, revoke the key);
//   turnstile → deletes the remy-id widget through Cloudflare's API.
// The console steps come from removalGuide() in src/lib/setup-providers.ts, the same steps the Web
// Remove section and the `setup_remove` MCP tool show. `--keep-provider` skips this part.
//   email-otp    → the Worker switches email codes off (setup.remove); `bun run setup email-otp`
//                  turns them back on (setup.restore, cli/setup-email-otp.ts);
//   core-secrets → cli/core-secrets.ts (stronger confirmation; the Worker is down until restored).
import { removeCommand, setupItem } from "../src/lib/setup-checklist";
import type { SetupItemId } from "../src/lib/setup-checklist";
import {
  GOOGLE_RESTORE_DAYS,
  fetchLiveGoogleAuthorizeUrl,
  googleClientIdFromUrl,
  probeGoogleClientGone,
  removalGuide,
} from "../src/lib/setup-providers";
import type { GuideField, GuideStep } from "../src/lib/setup-providers";
import {
  REMY_ID_CLIENT_NAME,
  REMY_ID_MCP_CLAUDE_CODE_COMMAND,
  REMY_ID_MCP_CLIENT_ID,
  REMY_ID_MCP_CLIENT_NAME,
  REMY_ID_MCP_REDIRECT_URIS,
  REMY_ID_MCP_SECRET_NAMES,
  REMY_ID_MCP_URL,
  REMY_ID_VAULT_FOLDER,
  providerRedirectUris,
} from "../src/lib/setup-spec";
import {
  adminRpc,
  deleteSecret,
  isProductionTarget,
  openUrl,
  readLine,
  remyIdOrigin,
  run,
  say,
  stop,
  vaultRemove,
  vaultSet,
  waitEnter,
} from "./_lib";
import { removeCoreSecrets } from "./core-secrets";

export interface RemoveOptions {
  /** Skip the typed confirmation (agents and scripts). Console steps still wait for Enter. */
  yes: boolean;
  /** Keep the NodeWarden copy (remove from the Worker only; `-- --sync` restores it). */
  keepVault: boolean;
  /** Leave the provider side alone (Google OAuth client, Apple Services ID and key, Turnstile widget). */
  keepProvider: boolean;
}

/** Polls the live checklist until the item no longer reads ok (secret changes take a few seconds). */
async function waitForRow(id: SetupItemId, wantStatus: (status: string) => boolean) {
  const rpc = adminRpc();
  for (let attempt = 0; attempt < 10; attempt++) {
    const status = await rpc.setup.status({});
    const row = status.readiness.find((r) => r.id === id);
    if (row && wantStatus(row.status)) {
      say(`ok   live ${remyIdOrigin()}: ${row.label} — ${row.status} (${row.detail})`);
      return;
    }
    await Bun.sleep(3000);
  }
  say(`warn live status for ${id} has not changed yet; check again with: bun run doctor`);
}

async function removeFromVault(names: ReadonlyArray<string>) {
  for (const name of names) {
    const result = await vaultRemove(name, REMY_ID_VAULT_FOLDER);
    if (result === "absent") {
      say(`--   ${name} was not in NodeWarden`);
    } else if (result === "unavailable") {
      say(
        `warn this Mac's vault tooling has no vault:remove task yet: remove ${name} from NodeWarden (${REMY_ID_VAULT_FOLDER}) in the web vault`,
      );
    }
  }
}

// ── Provider side ──────────────────────────────────────────────────────────────

/** Copies the value to look for on the console page (Cmd+F, Cmd+V finds it). */
function copyToFind(field: GuideField) {
  const copied = process.platform === "darwin" && run(["pbcopy"], { input: field.value }).ok;
  say(
    copied
      ? `     [COPIED] ${field.label}: ${field.value}  -> Cmd+F, Cmd+V finds it on the page`
      : `     [FIND]   ${field.label}: ${field.value}`,
  );
}

/** Walks one console step of a removal guide: open its page, show what to look for, wait. */
function walkRemovalStep(step: GuideStep, index: number, total: number, prompt: string) {
  say(`\nStep ${index + 1} of ${total} — ${step.title}`);
  say(`     ${step.description}`);
  if (step.actionUrl && step.actionLabel) {
    openUrl(step.actionUrl, step.actionLabel);
  }
  // The last field is the most specific one (Client ID, key name): that one goes on the clipboard.
  const fields = step.fields;
  for (const field of fields.slice(0, -1)) {
    say(`     ${field.label}: ${field.value}`);
  }
  const last = fields.at(-1);
  if (last) {
    copyToFind(last);
  }
  waitEnter(prompt);
}

/** Prints the terminal step's heading, so the CLI numbers its steps like the Web list. */
function announceRemoveStep(steps: ReadonlyArray<GuideStep>) {
  const index = steps.findIndex((step) => step.kind === "remove");
  if (index >= 0) {
    say(`\nStep ${index + 1} of ${steps.length} — ${steps[index].title}`);
  }
}

/** The Google client to delete: NodeWarden's copy, else the one the live sign-in sends users to. */
async function currentGoogleClient(): Promise<{
  clientId: string | null;
  clientSecret: string | null;
  source: string;
}> {
  const fromVault = process.env.GOOGLE_CLIENT_ID?.trim();
  if (fromVault) {
    return {
      clientId: fromVault,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || null,
      source: `NodeWarden (${REMY_ID_VAULT_FOLDER})`,
    };
  }
  const live = googleClientIdFromUrl(await fetchLiveGoogleAuthorizeUrl(remyIdOrigin()));
  return live
    ? { clientId: live, clientSecret: null, source: `the live sign-in (${remyIdOrigin()})` }
    : { clientId: null, clientSecret: null, source: "" };
}

function shortClientId(clientId: string): string {
  return clientId.length > 24 ? `${clientId.slice(0, 18)}…` : clientId;
}

/** Asks Google until it refuses the client: every 10s for 2 minutes, then the person decides. */
async function waitUntilGoogleRefuses(
  clientId: string,
  clientSecret: string | null,
): Promise<"gone" | "skipped"> {
  const redirect = providerRedirectUris("google")[0];
  const label = shortClientId(clientId);
  while (true) {
    for (let attempt = 1; attempt <= 12; attempt++) {
      const result = await probeGoogleClientGone(clientId, clientSecret, redirect);
      const seen = `sign-in: ${result.authorize}${result.secret ? `, secret: ${result.secret}` : ""}`;
      if (result.gone) {
        say(`ok   Google refuses client ${label} (${seen})`);
        return "gone";
      }
      if (attempt === 1) {
        say(
          `...  Google hasn't refused client ${label} yet (${seen}); checking every 10s for 2 minutes`,
        );
      }
      await Bun.sleep(10_000);
    }
    const answer = readLine(
      `     Google still hasn't refused client ${label}. Is it gone from Clients? Press Enter to check again, or type "skip" to remove the secrets anyway: `,
    ).toLowerCase();
    if (answer === "skip") {
      say(
        "warn removing the secrets although Google hasn't refused the client: make sure it is deleted in Google Cloud",
      );
      return "skipped";
    }
  }
}

/** Google: delete the OAuth client in the console (walked like the wizard), then prove it with Google. */
async function removeGoogleClient(): Promise<{
  steps: Array<GuideStep>;
  outcome: "gone" | "skipped" | "unverified";
}> {
  const { clientId, clientSecret, source } = await currentGoogleClient();
  const steps = removalGuide("google", { clientId });
  if (clientId) {
    say(`     Client to delete: ${clientId} (from ${source})`);
    const before = await probeGoogleClientGone(
      clientId,
      clientSecret,
      providerRedirectUris("google")[0],
    );
    if (before.gone) {
      say(
        `ok   Google already refuses this client (sign-in: ${before.authorize}): nothing to delete in Google Cloud`,
      );
      return { steps, outcome: "gone" };
    }
  } else {
    say(
      `warn no Google client ID in NodeWarden or on the live sign-in, so Google can't confirm the deletion: delete the ${REMY_ID_CLIENT_NAME} client by name`,
    );
  }
  steps.forEach((step, i) => {
    if (step.kind === "browser") {
      walkRemovalStep(
        step,
        i,
        steps.length,
        clientId
          ? "     Deleted it? Press Enter to check with Google... "
          : "     Deleted it? Press Enter... ",
      );
    }
  });
  if (!clientId) {
    return { steps, outcome: "unverified" };
  }
  return { steps, outcome: await waitUntilGoogleRefuses(clientId, clientSecret) };
}

/** Apple: remove the Services ID and revoke the key in the console. Apple has no public check. */
function removeAppleConsole(): Array<GuideStep> {
  const steps = removalGuide("apple", { clientId: process.env.APPLE_CLIENT_ID?.trim() || null });
  steps.forEach((step, i) => {
    if (step.kind === "browser") {
      walkRemovalStep(step, i, steps.length, "     Done? Press Enter... ");
    }
  });
  say("--   Apple has no public check for this: make sure both steps are done");
  return steps;
}

const CF_API = "https://api.cloudflare.com/client/v4";

interface CfWidget {
  sitekey: string;
  name: string;
}

function cfErrors(body: unknown): string {
  const errors = typeof body === "object" && body !== null && "errors" in body ? body.errors : null;
  return Array.isArray(errors)
    ? errors
        .map((e: unknown) =>
          typeof e === "object" && e !== null && "message" in e ? String(e.message) : "error",
        )
        .join("; ")
    : "unknown error";
}

/** Turnstile: delete the remy-id widget `bun run setup turnstile` created (Cloudflare API). */
async function deleteTurnstileWidget() {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const account = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const manual = `delete the "${REMY_ID_CLIENT_NAME}" widget in the Cloudflare dashboard (Turnstile)`;
  if (!token || !account) {
    say(`warn CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing: ${manual}`);
    return;
  }
  const base = `${CF_API}/accounts/${encodeURIComponent(account)}/challenges/widgets`;
  const headers = { Authorization: `Bearer ${token}` };
  const listed = await fetch(`${base}?per_page=100`, { headers });
  const body: unknown = await listed.json();
  const result = typeof body === "object" && body !== null && "result" in body ? body.result : null;
  if (!listed.ok || !Array.isArray(result)) {
    say(
      `warn could not list Turnstile widgets (HTTP ${listed.status}: ${cfErrors(body)}): ${manual}`,
    );
    return;
  }
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();
  const widgets = result.filter(
    (w: unknown): w is CfWidget =>
      typeof w === "object" &&
      w !== null &&
      "sitekey" in w &&
      "name" in w &&
      (w.name === REMY_ID_CLIENT_NAME || (siteKey !== undefined && w.sitekey === siteKey)),
  );
  if (widgets.length === 0) {
    say(`--   no "${REMY_ID_CLIENT_NAME}" Turnstile widget in Cloudflare`);
    return;
  }
  for (const widget of widgets) {
    const done = await fetch(`${base}/${encodeURIComponent(widget.sitekey)}`, {
      method: "DELETE",
      headers,
    });
    if (done.ok) {
      say(
        `ok   deleted Turnstile widget "${widget.name}" (site key ${widget.sitekey}) in Cloudflare`,
      );
    } else {
      say(
        `warn could not delete Turnstile widget "${widget.name}" (HTTP ${done.status}: ${cfErrors(await done.json().catch(() => null))}): ${manual}`,
      );
    }
  }
}

/** What to run to set the item up again, given what was kept. */
function setUpAgain(
  id: SetupItemId,
  options: RemoveOptions,
  providerRemoved: boolean,
): Array<string> {
  const command = setupItem(id).command ?? "";
  if (setupItem(id).removeVia !== "terminal") {
    return [`To set it up again: ${command}`];
  }
  if (id === "google" && providerRemoved) {
    const restore = options.keepVault
      ? `restore it there, then ${command} -- --sync`
      : `restore it there, restore GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET from NodeWarden's Trash, then ${command} -- --sync`;
    return [
      `Google keeps the deleted client for about ${GOOGLE_RESTORE_DAYS} days under Clients → Restore deleted OAuth clients.`,
      `To undo this removal: ${restore}`,
      `To set it up again from scratch: ${command} -- --wizard`,
    ];
  }
  if (id === "turnstile") {
    // setup-turnstile creates a new widget whenever NodeWarden has no keys.
    return [`To set it up again: ${command}${options.keepVault ? " -- --sync" : ""}`];
  }
  return [`To set it up again: ${command}${options.keepVault ? " -- --sync" : " -- --wizard"}`];
}

export async function removeItem(id: SetupItemId, options: RemoveOptions) {
  const item = setupItem(id);
  if (item.removeVia === "none") {
    stop(`${item.label} can't be removed. ${item.removeNote}`);
  }
  if (id === "core-secrets") {
    // Takes the whole Worker (and this CLI's signed door) down: its own confirmation and checks.
    await removeCoreSecrets(options);
    return;
  }
  const production = isProductionTarget();
  if (item.removeVia === "terminal" && !production) {
    stop(
      `${item.label} lives in the production Worker's secrets and NodeWarden; a local dev server reads it from fnox. Unset REMY_ID_URL to remove it from production.`,
    );
  }
  // A deleted Turnstile widget or a revoked Apple key can't come back, so keys kept for
  // `-- --sync` need the provider side too. (A deleted Google client is restorable for ~30 days.)
  const keepProvider =
    options.keepProvider || ((id === "turnstile" || id === "apple") && options.keepVault);
  say(`\nRemove ${item.label} (${remyIdOrigin()})`);
  say(`     ${item.removeNote}`);
  if (options.keepVault) {
    say("     --keep-vault: NodeWarden keeps its copy, so `-- --sync` can restore it.");
  }
  if (keepProvider && item.removeVia === "terminal") {
    say(
      `     ${options.keepProvider ? "--keep-provider" : "--keep-vault"}: the provider side (OAuth client, Services ID and key, or widget) stays as it is.`,
    );
  }
  if (!options.yes) {
    const word = item.removeLabel.toLowerCase();
    const answer = readLine(`     Type "${word}" to confirm: `);
    if (answer !== word) {
      stop("Cancelled: nothing removed.");
    }
  }

  let providerRemoved = false;
  if (item.removeVia === "server") {
    // The Worker does it itself (email codes off, MCP client deleted): the same setup.remove the
    // Web button and the setup_remove MCP tool call.
    const result = await adminRpc().setup.remove({ id });
    if (result.outcome === "removed" && id === "mcp") {
      // Its NodeWarden copy goes next (below), so skip the message's "run this in a terminal" part.
      say(`ok   deleted ${REMY_ID_MCP_CLIENT_ID} with its consents and tokens`);
    } else {
      say(`${result.outcome === "removed" ? "ok  " : "--  "} ${result.message}`);
    }
  } else {
    if (!keepProvider) {
      if (id === "google") {
        const google = await removeGoogleClient();
        providerRemoved = google.outcome !== "skipped";
        announceRemoveStep(google.steps);
      } else if (id === "apple") {
        announceRemoveStep(removeAppleConsole());
        providerRemoved = true;
      } else if (id === "turnstile") {
        await deleteTurnstileWidget();
        providerRemoved = true;
      }
    }
    for (const name of item.removeKeys) {
      deleteSecret(name);
    }
  }
  if (!production) {
    if (item.removeKeys.length > 0) {
      say("--   local target: NodeWarden left alone (it holds production's copy)");
    }
  } else if (!options.keepVault) {
    await removeFromVault(item.removeKeys);
  }
  await waitForRow(id, (status) => status !== "ok");
  say("");
  for (const line of setUpAgain(id, options, providerRemoved)) {
    say(line);
  }
}

/**
 * `bun run setup mcp`: registers (or repairs) the staff-only MCP client, keeps its ID and secret
 * in NodeWarden, and prints how to connect Claude and Claude Code.
 */
export async function setupMcp() {
  const rpc = adminRpc();
  const before = await rpc.setup.status({});
  const state = before.mcp.clientState;
  const vaultHasSecret = Boolean(process.env.MCP_CLIENT_SECRET?.trim());
  say(`\nMCP connector client ${REMY_ID_MCP_CLIENT_ID} on ${remyIdOrigin()}: ${state}`);

  // New client, or an existing one whose secret NodeWarden lost: issue a secret (shown once, stored).
  // Otherwise just re-sync its redirect URIs and staff-only policy.
  const rotate = state !== "missing" && !vaultHasSecret && isProductionTarget();
  const result = await rpc.clients.register({
    clientId: REMY_ID_MCP_CLIENT_ID,
    name: REMY_ID_MCP_CLIENT_NAME,
    applicationType: "web",
    redirectUris: [...REMY_ID_MCP_REDIRECT_URIS],
    staffOnly: true,
    skipConsent: true,
    rotate,
  });
  if (result.outcome === "updated") {
    say("ok   client already registered: redirect URIs and staff-only policy re-synced");
  } else {
    say(`ok   client ${result.outcome}${rotate ? " (new secret: NodeWarden had none)" : ""}`);
  }
  if (result.clientSecret && !isProductionTarget()) {
    say("--   local target: secret not stored (NodeWarden holds production's MCP client)");
  } else if (result.clientSecret) {
    await vaultSet(REMY_ID_MCP_SECRET_NAMES[0], result.clientId);
    await vaultSet(REMY_ID_MCP_SECRET_NAMES[1], result.clientSecret);
    say(
      `ok   stored ${REMY_ID_MCP_SECRET_NAMES.join(" and ")} in NodeWarden (${REMY_ID_VAULT_FOLDER})`,
    );
  }
  await waitForRow("mcp", (status) => status === "ok");

  say("\nConnect an MCP client (sign in with an email in ADMIN_EMAILS):");
  say(`  Claude (claude.ai / desktop): Settings → Connectors → Add custom connector`);
  say(`     URL ${REMY_ID_MCP_URL}, Advanced: client ID ${REMY_ID_MCP_CLIENT_ID},`);
  say(`     client secret = MCP_CLIENT_SECRET from NodeWarden (${REMY_ID_VAULT_FOLDER})`);
  say(`  Claude Code: ${REMY_ID_MCP_CLAUDE_CODE_COMMAND}`);
  say(`\nRemove it again with: ${removeCommand("mcp")}`);
}
