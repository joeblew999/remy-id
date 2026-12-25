// `bun run setup <item> -- --remove` and `bun run setup mcp`: the terminal half of setup items.
// Removal rules come from src/lib/setup-checklist.ts (the same ones the Web Remove buttons and the
// `setup_remove` MCP tool follow). Admin calls go through the signed oRPC client (adminRpc), so
// they hit exactly the procedures the Web and MCP use. Never prints secret values.
// Removal undoes the provider side too, so the wizard can be tested from a clean slate:
//   google    → walks the console step (delete the OAuth client), then asks Google until it refuses
//               the client (authorize + token probes) before the secrets go;
//   apple     → walks the console steps (remove the Services ID, revoke the key, turn Sign in with
//               Apple off on the primary App ID), then asks Apple until it refuses the Services ID;
//   turnstile → deletes the remy-id widget through Cloudflare's API, then checks it is gone.
// The console steps come from removalGuide() in src/lib/setup-providers.ts, the same steps the Web
// Remove section and the `setup_remove` MCP tool show. `--keep-provider` skips this part.
//   email-otp    → the Worker switches email codes off (setup.remove); `bun run setup email-otp`
//                  turns them back on (setup.restore, cli/setup-email-otp.ts);
//   core-secrets → cli/core-secrets.ts (stronger confirmation; the Worker is down until restored);
//   access       → cli/setup-access.ts (the Worker values first, then Cloudflare, then the vault).
import { cfApiBase } from "./cloudflare-api";
import { probeAppleClientGone, readAppleSettings } from "../src/lib/apple-protocol";
import { BEARER_SCOPES, connectorScopes } from "../src/lib/scopes";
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
  REMY_ID_MCP_CLIENT_ID,
  REMY_ID_MCP_CLIENT_NAME,
  REMY_ID_MCP_REDIRECT_URIS,
  REMY_ID_MCP_SECRET_NAMES,
  providerRedirectUris,
} from "../src/lib/setup-spec";
import {
  adminRpc,
  cliSite,
  cliVault,
  deleteSecret,
  isDeployedTarget,
  openUrl,
  readLine,
  removeFromVault,
  remyIdOrigin,
  run,
  say,
  stop,
  targetCmd,
  targetRpc,
  waitEnter,
} from "./_lib";
import { clipboardCommand } from "./terminal";
import { removeCoreSecrets } from "./core-secrets";
import { removeAccess } from "./setup-access";
import { forgetCliSignIns } from "./setup-cli";
import { workerSecretsOrGone } from "./worker-state";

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
  // The readiness rows are in setup.status's short view too: asked without a sign-in, so a remove
  // that ends this person's own sign-in (`cli`) can still watch the Worker catch up.
  const rpc = targetRpc(remyIdOrigin());
  for (let attempt = 0; attempt < 10; attempt++) {
    const status = await rpc.setup.status({});
    const row = status.readiness.find((r) => r.id === id);
    if (row && wantStatus(row.status)) {
      say(`ok   live ${remyIdOrigin()}: ${row.label} — ${row.status} (${row.detail})`);
      return;
    }
    await Bun.sleep(3000);
  }
  say(
    `warn live status for ${id} has not changed yet; check again with: ${targetCmd("bun run doctor")}`,
  );
}

// ── Provider side ──────────────────────────────────────────────────────────────

/** Copies the value to look for on the console page (Cmd+F, Cmd+V finds it; printed elsewhere). */
function copyToFind(field: GuideField) {
  const clipboard = clipboardCommand(process.platform);
  const copied = clipboard !== null && run(clipboard, { input: field.value }).ok;
  say(
    copied
      ? `     [COPIED] ${field.label}: ${field.value}  -> Cmd+F, Cmd+V finds it on the page`
      : `     [FIND]   ${field.label}: ${field.value}`,
  );
}

/** Walks one console step of a removal guide: open its page, show what to look for, wait. */
async function walkRemovalStep(step: GuideStep, index: number, total: number, prompt: string) {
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
  await waitEnter(prompt);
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
      source: cliVault().place,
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
  const redirect = providerRedirectUris("google", cliSite())[0];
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
    const answer = (
      await readLine(
        `     Google still hasn't refused client ${label}. Is it gone from Clients? Press Enter to check again, or type "skip" to remove the secrets anyway: `,
      )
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
  const site = cliSite();
  const steps = removalGuide(site, "google", { clientId });
  if (clientId) {
    say(`     Client to delete: ${clientId} (from ${source})`);
    const before = await probeGoogleClientGone(
      clientId,
      clientSecret,
      providerRedirectUris("google", site)[0],
    );
    if (before.gone) {
      say(
        `ok   Google already refuses this client (sign-in: ${before.authorize}): nothing to delete in Google Cloud`,
      );
      return { steps, outcome: "gone" };
    }
  } else {
    say(
      `warn no Google client ID in ${cliVault().name} or on the live sign-in, so Google can't confirm the deletion: delete the ${site.clientName} client by name`,
    );
  }
  for (const [i, step] of steps.entries()) {
    if (step.kind === "browser") {
      await walkRemovalStep(
        step,
        i,
        steps.length,
        clientId
          ? "     Deleted it? Press Enter to check with Google... "
          : "     Deleted it? Press Enter... ",
      );
    }
  }
  if (!clientId) {
    return { steps, outcome: "unverified" };
  }
  return { steps, outcome: await waitUntilGoogleRefuses(clientId, clientSecret) };
}

/**
 * Asks Apple until it refuses the Services ID (its authorize page answers invalid_client, and a
 * secret from NodeWarden's key no longer passes): every 10s for 2 minutes, then the person decides.
 */
async function waitUntilAppleRefuses(servicesId: string): Promise<"gone" | "skipped"> {
  const redirectUri = providerRedirectUris("apple", cliSite())[0];
  const key = readAppleSettings(process.env);
  while (true) {
    for (let attempt = 1; attempt <= 12; attempt++) {
      const result = await probeAppleClientGone({ servicesId, redirectUri, key });
      const seen = `sign-in: ${result.authorize}${result.secret ? `, secret: ${result.secret}` : ""}`;
      if (result.gone) {
        say(`ok   Apple refuses ${servicesId} (${seen})`);
        return "gone";
      }
      if (attempt === 1) {
        say(
          `...  Apple hasn't refused ${servicesId} yet (${seen}); checking every 10s for 2 minutes`,
        );
      }
      await Bun.sleep(10_000);
    }
    const answer = (
      await readLine(
        `     Apple still accepts ${servicesId}. Is it removed under Services IDs? Press Enter to check again, or type "skip" to remove the values anyway: `,
      )
    ).toLowerCase();
    if (answer === "skip") {
      say(
        "warn removing the values although Apple hasn't refused the Services ID: make sure it is removed in Apple Developer",
      );
      return "skipped";
    }
  }
}

/** Apple: remove the Services ID, revoke the key, turn off the primary App ID; then prove it with Apple. */
async function removeAppleConsole(): Promise<Array<GuideStep>> {
  const servicesId = process.env.APPLE_CLIENT_ID?.trim() || null;
  const steps = removalGuide(cliSite(), "apple", { clientId: servicesId });
  for (const [i, step] of steps.entries()) {
    if (step.kind === "browser") {
      await walkRemovalStep(
        step,
        i,
        steps.length,
        servicesId && i === 0
          ? "     Removed it? Press Enter (Apple is asked at the end)... "
          : "     Done? Press Enter... ",
      );
    }
  }
  if (servicesId) {
    await waitUntilAppleRefuses(servicesId);
  } else {
    say(
      `warn no APPLE_CLIENT_ID in ${cliVault().name}, so Apple can't confirm the removal: make sure the steps above are done`,
    );
  }
  return steps;
}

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

/**
 * Turnstile: delete the target's widget `bun run setup turnstile` created (Cloudflare API, with the
 * Shared CLOUDFLARE_API_TOKEN). Only widgets named after the target's Worker (remy-id, or
 * remy-id-staging) are touched: the account also holds the other target's and other services'
 * widgets. Then checks with Cloudflare's API that each is gone (GET answers 404).
 * (siteverify is no proof here: it kept accepting a deleted widget's secret for over 30s.)
 * Returns false when it couldn't delete (the person has to do it in the dashboard).
 */
async function deleteTurnstileWidget(): Promise<boolean> {
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const account = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const widgetName = cliSite().clientName;
  const manual = `delete the "${widgetName}" widget in the Cloudflare dashboard (Turnstile)`;
  if (!token || !account) {
    say(`warn CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID missing: ${manual}`);
    return false;
  }
  const base = `${cfApiBase()}/accounts/${encodeURIComponent(account)}/challenges/widgets`;
  const headers = { Authorization: `Bearer ${token}` };
  const listed = await fetch(`${base}?per_page=100`, { headers });
  const body: unknown = await listed.json();
  const result = typeof body === "object" && body !== null && "result" in body ? body.result : null;
  if (!listed.ok || !Array.isArray(result)) {
    say(
      `warn could not list Turnstile widgets (HTTP ${listed.status}: ${cfErrors(body)}): ${manual}`,
    );
    return false;
  }
  const all = result.filter(
    (w: unknown): w is CfWidget =>
      typeof w === "object" &&
      w !== null &&
      "sitekey" in w &&
      typeof w.sitekey === "string" &&
      "name" in w &&
      typeof w.name === "string",
  );
  // Only remy-id's own widget. NodeWarden's site key pointing at a widget with another name means it
  // was pointed at a shared one by hand: deleting that would break the other services using it.
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();
  const foreign = siteKey
    ? all.find((w) => w.sitekey === siteKey && w.name !== widgetName)
    : undefined;
  if (foreign) {
    say(
      `warn ${cliVault().name}'s TURNSTILE_SITE_KEY belongs to the widget "${foreign.name}", not "${widgetName}": left alone (other services may use it)`,
    );
  }
  const widgets = all.filter((w) => w.name === widgetName);
  if (widgets.length === 0) {
    say(`--   no "${widgetName}" Turnstile widget in Cloudflare`);
    return true;
  }
  let allGone = true;
  for (const widget of widgets) {
    const url = `${base}/${encodeURIComponent(widget.sitekey)}`;
    const done = await fetch(url, { method: "DELETE", headers });
    if (!done.ok) {
      say(
        `warn could not delete Turnstile widget "${widget.name}" (HTTP ${done.status}: ${cfErrors(await done.json().catch(() => null))}): ${manual}`,
      );
      allGone = false;
      continue;
    }
    const check = await fetch(url, { headers });
    if (check.status === 404) {
      say(
        `ok   deleted Turnstile widget "${widget.name}" (site key ${widget.sitekey}); Cloudflare no longer has it`,
      );
    } else {
      say(
        `warn deleted Turnstile widget "${widget.name}" but Cloudflare still answers HTTP ${check.status} for it: check the dashboard (Turnstile)`,
      );
      allGone = false;
    }
  }
  return allGone;
}

/** What to run to set the item up again, given what was kept. */
function setUpAgain(
  id: SetupItemId,
  options: RemoveOptions,
  providerRemoved: boolean,
): Array<string> {
  const command = targetCmd(setupItem(id).command ?? "");
  if (setupItem(id).removeVia !== "terminal") {
    return [`To set it up again: ${command}`];
  }
  if (id === "google" && providerRemoved) {
    const restore = options.keepVault
      ? `restore it there, then ${command} -- --sync`
      : `restore it there, ${cliVault().undo(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"])}, then ${command} -- --sync`;
    return [
      `Google keeps the deleted client for about ${GOOGLE_RESTORE_DAYS} days under Clients → Restore deleted OAuth clients.`,
      `To undo this removal: ${restore}`,
      `To set it up again from scratch: ${command} -- --wizard`,
    ];
  }
  if (id === "alerts") {
    // A new signing secret is made when the store has none: the receiver needs it again.
    return [
      options.keepVault
        ? `To set it up again: ${command} -- --sync`
        : `To set it up again: ${command} -- --webhook <url> (a new signing secret for the receiver)`,
    ];
  }
  if (id === "turnstile") {
    // setup-turnstile reads the widget's keys back from Cloudflare, or creates a new widget.
    return [`To set it up again: ${command}`];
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
  if (id === "access") {
    // Its Worker values, Cloudflare pieces and vault names differ: its own order and checks.
    await removeAccess(options);
    return;
  }
  const deployed = isDeployedTarget();
  const target = cliSite().target;
  if (item.removeVia === "terminal" && !deployed) {
    stop(
      `${item.label} lives in the ${target.name} Worker's secrets and ${cliVault().name}; a local dev server reads the same values. Unset REMY_ID_URL to remove it from ${target.name}.`,
    );
  }
  // A deleted Turnstile widget or a revoked Apple key can't come back, so keys kept for
  // `-- --sync` need the provider side too. (A deleted Google client is restorable for ~30 days.)
  const keepProvider =
    options.keepProvider || ((id === "turnstile" || id === "apple") && options.keepVault);
  say(`\nRemove ${item.label} (${remyIdOrigin()})`);
  // The checklist note describes a full removal; with both kept only the Worker secrets go.
  say(
    keepProvider && options.keepVault && item.removeVia === "terminal"
      ? `     Removes ${item.removeKeys.join(" and ")} from the Worker only.`
      : `     ${item.removeNote}`,
  );
  if (options.keepVault) {
    say(
      id === "turnstile"
        ? "     --keep-vault: the widget stays in Cloudflare, so `-- --sync` reads its keys back."
        : `     --keep-vault: ${cliVault().name} keeps its copy, so \`-- --sync\` can restore it.`,
    );
  }
  if (keepProvider && item.removeVia === "terminal") {
    say(
      `     ${options.keepProvider ? "--keep-provider" : "--keep-vault"}: the provider side (OAuth client, Services ID and key, or widget) stays as it is.`,
    );
  }
  if (!options.yes) {
    const word = item.removeLabel.toLowerCase();
    const answer = await readLine(`     Type "${word}" to confirm: `, false, "--yes");
    if (answer !== word) {
      stop("Cancelled: nothing removed.");
    }
  }

  // A Worker that isn't deployed (remove-all after a failed first deploy) has no secrets to delete
  // and no checklist to ask: the vault and provider sides still go.
  const worker = item.removeVia === "terminal" ? await workerSecretsOrGone() : { names: "" };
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
    if (id === "cli") {
      // The Worker revoked every sign-in with the client: this computer's file goes too.
      say(forgetCliSignIns());
    }
  } else {
    if (!keepProvider) {
      if (id === "google") {
        const google = await removeGoogleClient();
        providerRemoved = google.outcome !== "skipped";
        announceRemoveStep(google.steps);
      } else if (id === "apple") {
        announceRemoveStep(await removeAppleConsole());
        providerRemoved = true;
      } else if (id === "turnstile") {
        providerRemoved = await deleteTurnstileWidget();
      }
    }
    // Turnstile: secret key first. With only the site key gone, the Worker would still demand a
    // token the page no longer renders a widget for, and every email code request would fail.
    // Optional values (Apple's bundle IDs) go too: removal leaves nothing of the item behind.
    const all = [...item.removeKeys, ...(item.optionalKeys ?? [])];
    const keys = id === "turnstile" ? all.reverse() : all;
    if ("gone" in worker) {
      say(`--   ${worker.gone}`);
    } else {
      for (const name of keys) {
        await deleteSecret(name);
      }
    }
  }
  if (!deployed) {
    if (item.removeKeys.length > 0) {
      say(`--   local dev server: ${cliVault().name} left alone (it holds ${target.name}'s copy)`);
    }
  } else if (!options.keepVault) {
    await removeFromVault([...item.removeKeys, ...(item.optionalKeys ?? [])]);
  }
  if (!("gone" in worker)) {
    await waitForRow(id, (status) => status !== "ok");
  }
  say("");
  for (const line of setUpAgain(id, options, providerRemoved)) {
    say(line);
  }
}

/** `--grant <scope>` / `--revoke <scope>` values (repeatable). */
function flagValues(args: ReadonlyArray<string>, flag: string): Array<string> {
  return args.flatMap((arg, i) => (arg === flag && args[i + 1] ? [args[i + 1] ?? ""] : []));
}

/**
 * `bun run setup mcp [-- --grant <scope>] [-- --revoke <scope>]`: registers the MCP connector
 * client for the OIDC scopes plus its Remy ID scopes (plans/scopes.md: the defaults, setup:remove
 * included, for a new client; the ones it has otherwise), staff-only, with a consent screen that
 * lists what the connector may do. /api/mcp honours a token's scopes only while the client is
 * still registered for them, so a --revoke takes effect at once; new scopes need a reconnect.
 *
 * A public client (native: PKCE, no secret; plans/product.md stage 8), so nothing goes in the
 * secrets store and connecting needs nothing from it (`bun run mcp:connect`). A client an older
 * setup registered with a secret is registered again as a public one (connected clients sign in
 * again), and the old ID and secret it left in the store are removed.
 */
export async function setupMcp(args: ReadonlyArray<string> = []) {
  const rpc = adminRpc();
  const before = await rpc.setup.status({});
  const state = before.mcp.clientState;
  say(`\nMCP connector client ${REMY_ID_MCP_CLIENT_ID} on ${remyIdOrigin()}: ${state}`);

  const existing = (await rpc.clients.list({ clientId: REMY_ID_MCP_CLIENT_ID })).items[0];
  const wanted = connectorScopes(existing?.scopes ?? [], {
    grant: flagValues(args, "--grant"),
    revoke: flagValues(args, "--revoke"),
  });
  if (!wanted.ok) {
    stop(wanted.problem);
  }
  const had = new Set(existing?.scopes ?? []);
  const scopesChanged =
    existing !== undefined &&
    (had.size !== wanted.scopes.length || wanted.scopes.some((scope) => !had.has(scope)));

  if (existing && existing.applicationType !== "native") {
    // A client with a secret can't become a public one in place: setup.remove deletes it (audited),
    // with its consents and tokens, so connected MCP clients sign in again.
    await rpc.setup.remove({ id: "mcp" });
    say(
      `ok   removed the old ${REMY_ID_MCP_CLIENT_ID} (it needed a secret): connected MCP clients sign in again`,
    );
  }
  const result = await rpc.clients.register({
    clientId: REMY_ID_MCP_CLIENT_ID,
    name: REMY_ID_MCP_CLIENT_NAME,
    applicationType: "native",
    redirectUris: [...REMY_ID_MCP_REDIRECT_URIS],
    scopes: wanted.scopes,
    staffOnly: true,
    // The person sees what the connector may do (setup:remove can't be undone) before allowing it.
    skipConsent: false,
  });
  say(
    result.outcome === "updated"
      ? "ok   client already registered: redirect URIs, scopes and staff-only policy re-synced"
      : `ok   client ${result.outcome} (public: no secret)`,
  );
  say(`ok   Remy ID scopes: ${wanted.remy.join(" ") || "(none)"}`);
  const notGranted = BEARER_SCOPES.filter((scope) => !wanted.remy.includes(scope));
  if (notGranted.length > 0) {
    say(`--   not granted (add with -- --grant <scope>): ${notGranted.join(" ")}`);
  }
  if (scopesChanged) {
    say(
      "!!   scopes changed: removed ones stop working at once; for added ones, disconnect and reconnect the connector",
    );
  }
  // The secret an older setup kept is no use now: remove it (kept for secrets:restore, as any remove).
  const legacy = REMY_ID_MCP_SECRET_NAMES.filter((name) => Boolean(process.env[name]?.trim()));
  if (legacy.length > 0 && isDeployedTarget()) {
    await removeFromVault([...legacy]);
  }
  await waitForRow("mcp", (status) => status === "ok");

  const site = cliSite();
  say("\nConnect an MCP client (staff sign in; nothing from the secrets store is needed):");
  say(`  Claude Code: ${targetCmd("bun run mcp:connect -- --apply")}`);
  say(`     (or run it yourself: ${site.mcpClaudeCodeCommand})`);
  say("  Claude (claude.ai / desktop): Settings → Connectors → Add custom connector");
  say(
    `     URL ${site.mcpUrl}, Advanced: client ID ${REMY_ID_MCP_CLIENT_ID}, client secret left blank`,
  );
  say(`  Any other client: ${targetCmd("bun run mcp:connect")} prints what it needs`);
  say(`\nRemove it again with: ${targetCmd(removeCommand("mcp") ?? "")}`);
}
