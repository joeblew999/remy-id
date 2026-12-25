// `bun run setup app …`: the "add app" item (plans/mobile-sign-in.md), one Remy app at a time,
// through the signed oRPC client: apps.list / apps.check / apps.add / apps.update / apps.remove,
// the same procedures /admin/apps and the MCP tools call (src/contract/apps.ts). Usage: APP_USAGE in
// cli/app-args.ts. Aim it at a local dev server with REMY_ID_URL=http://localhost:5174.
//
// add/update print the `plugins` block for the app's tauri.conf.json, then walk what is left in the
// Apple and Google consoles (open the page, copy each value); remove walks the undo steps. Never
// prints a secret (the web client is registered with `bun run register:client`).
import type { SetupStep } from "../src/contract/steps";
import { FIRST_PARTY_LABEL, clientFirstPartyText } from "../src/lib/admin-catalog";
import { rpcErrorMessage } from "../src/lib/rpc-errors";
import { adminRpc, copyValue, openUrl, readLine, remyIdOrigin, say, stop, waitEnter } from "./_lib";
import { APP_USAGE, parseAppCommand } from "./app-args";

const STATE_MARK = { ok: "ok  ", warn: "warn", missing: "miss" } as const;

async function walk(steps: ReadonlyArray<SetupStep>, interactive: boolean) {
  if (steps.length === 0) {
    return;
  }
  say("\nWhat is left outside Remy ID:");
  for (const step of steps) {
    say(`\n${step.number}. ${step.title}`);
    say(`     ${step.description}`);
    if (!interactive) {
      if (step.actionUrl) {
        say(`     ${step.actionLabel ?? "Open"}: ${step.actionUrl}`);
      }
      for (const field of step.fields) {
        say(`     ${field.label}: ${field.value}`);
      }
      continue;
    }
    if (step.actionUrl && step.actionLabel) {
      openUrl(step.actionUrl, step.actionLabel);
    }
    for (const field of step.fields) {
      copyValue(field.value, field.label);
      await waitEnter("     Paste it, then press Enter... ");
    }
    if (step.fields.length === 0 && step.actor === "browser") {
      await waitEnter("     Done (or skip for now)? Press Enter... ");
    }
  }
}

function printConfig(config: {
  clientId: string | null;
  redirectUri: string | null;
  loopbackRedirectUri: string | null;
  nativeApple: boolean;
  resource: string;
  tauriConf: string;
}) {
  say(`\nThe app's resource (its API checks this as the access token's aud): ${config.resource}`);
  if (!config.clientId) {
    return;
  }
  say(`\nThe app's client: ${config.clientId}`);
  if (config.redirectUri) {
    say(`  redirect (phones, desktop deep link): ${config.redirectUri}`);
  }
  if (config.loopbackRedirectUri) {
    say(`  redirect (desktop loopback):          ${config.loopbackRedirectUri}`);
  }
  say(`  native Sign in with Apple on iPhone:  ${config.nativeApple ? "on" : "off"}`);
  say("\nPaste into the app's tauri.conf.json (clients/README.md):");
  say(config.tauriConf);
}

async function main() {
  const command = parseAppCommand(process.argv.slice(2));
  if (command.kind === "help") {
    if (command.problem) {
      say(`err  ${command.problem}\n`);
    }
    say(APP_USAGE);
    process.exit(command.problem ? 2 : 0);
  }
  const json = process.argv.includes("--json");
  const interactive = process.stdin.isTTY === true && !json;
  const rpc = adminRpc();
  const origin = remyIdOrigin();
  const fail = (error: unknown) => stop(`${origin}: ${rpcErrorMessage(error)}`);

  if (command.kind === "list") {
    const { apps } = await rpc.apps.list({}).catch(fail);
    if (json) {
      say(JSON.stringify(apps, null, 2));
      return;
    }
    say(`Remy apps on ${origin}: ${apps.length}`);
    for (const app of apps) {
      const platforms = [
        app.ios ? `iPhone ${app.ios.bundleId}${app.ios.apple ? " (Apple)" : ""}` : null,
        app.android ? `Android ${app.android.packageName}` : null,
        app.desktop ? `desktop${app.desktop.loopback ? " (loopback)" : ""}` : null,
      ].filter(Boolean);
      say(
        `\n  ${app.id} — ${app.name}${app.firstParty ? ` (${FIRST_PARTY_LABEL.toLowerCase()})` : ""}`,
      );
      say(`      ${platforms.join(" · ") || "no platforms"}`);
      for (const client of app.clients) {
        say(
          `      ${client.kind} client ${client.clientId}: ${client.state} (${client.detail})${client.firstParty ? `, ${FIRST_PARTY_LABEL.toLowerCase()}` : ""}`,
        );
      }
      for (const problem of app.problems) {
        say(`      warn ${problem}`);
      }
    }
    return;
  }

  if (command.kind === "check") {
    const result = await rpc.apps.check({ id: command.id }).catch(fail);
    if (json) {
      say(JSON.stringify(result, null, 2));
    } else {
      say(`Checking ${command.id} on ${origin}:`);
      for (const check of result.checks) {
        say(`  ${STATE_MARK[check.status]} ${check.subject}: ${check.message}`);
      }
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (command.kind === "add" || command.kind === "update") {
    const result =
      command.kind === "add"
        ? await rpc.apps.add(command.input).catch(fail)
        : await rpc.apps.update(command.input).catch(fail);
    if (json) {
      say(JSON.stringify({ ...result, webClientSecret: undefined }, null, 2));
      return;
    }
    const outcome = "outcome" in result ? result.outcome : "updated";
    say(`ok   ${result.app.id} (${result.app.name}) ${outcome} on ${origin}`);
    say(
      `     ${FIRST_PARTY_LABEL}: ${clientFirstPartyText(result.app)}${result.app.firstParty ? "" : " (--first-party marks it, for an app you run yourself)"}`,
    );
    for (const problem of result.app.problems) {
      say(`warn ${problem}`);
    }
    if ("webClientSecret" in result && result.webClientSecret) {
      say(
        "note a web client secret was issued; it is not printed here. Rotate it into the app's Worker with: bun run register:client -- --rotate",
      );
    }
    printConfig(result.config);
    await walk(command.walk ? result.steps : [], interactive);
    say(`\nCheck it any time: bun run setup app check ${result.app.id}`);
    return;
  }

  // remove
  if (!command.yes) {
    if (!interactive) {
      stop("Removing an app needs --yes when there is no terminal to confirm in.");
    }
    const typed = await readLine(
      `Type the app id to remove ${command.id} (its clients, tokens and Apple grants): `,
      false,
      "--yes",
    );
    if (typed !== command.id) {
      stop("Nothing removed.");
    }
  }
  const removed = await rpc.apps.remove({ id: command.id }).catch(fail);
  if (json) {
    say(JSON.stringify(removed, null, 2));
    return;
  }
  say(`ok   removed ${removed.id} (${removed.name}) from ${origin}`);
  for (const client of removed.clients) {
    say(
      `     client ${client.clientId}: ${client.accessTokens} access tokens, ${client.refreshTokens} refresh tokens, ${client.consents} consents deleted`,
    );
  }
  const grants = removed.appleGrants;
  if (grants.deleted > 0) {
    say(
      `     Apple: ${grants.revoked} revoked${grants.failed ? `, ${grants.failed} retried for 24h (bun run admin audit notices)` : ""}`,
    );
  }
  await walk(command.walk ? removed.steps : [], interactive);
  say(
    `\nSet it up again with: bun run setup app add ${removed.id} --name "${removed.name}" [--ios …] [--android …]`,
  );
}

await main();
