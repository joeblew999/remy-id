// Pure argument parsing for `bun run setup app …` (cli/setup-app.ts), so tests can check it: turns
// the flags into the apps.add / apps.update input of the oRPC contract (server/contract/apps.ts).
// The web client is not added here: `bun run register:client` keeps its secret off the terminal
// (straight into the app's Worker), and /admin/apps shows it once.
import type { z } from "zod";
import { AddAppInputSchema, AppIdSchema, UpdateAppInputSchema } from "../../server/contract/apps";

export type AppCommand =
  | { kind: "list" }
  | { kind: "check"; id: string }
  | { kind: "add"; input: z.input<typeof AddAppInputSchema>; walk: boolean }
  | { kind: "update"; input: z.input<typeof UpdateAppInputSchema>; walk: boolean }
  | { kind: "remove"; id: string; yes: boolean; walk: boolean }
  | { kind: "help"; problem: string | null };

export const APP_USAGE = `Usage:
  bun run setup app list
  bun run setup app check <appId>
  bun run setup app add <appId> --name <name> [--ios <bundle id> [--no-apple]]
        [--android <package> [--google-android <client id>]... [--sha1 <fingerprint>]...]
        [--desktop-loopback] [--client-id <id>] [--events-uri <url>] [--first-party] [--no-walk]
  bun run setup app update <appId> [--name <name>] [--ios <bundle id> | --no-ios] [--apple | --no-apple]
        [--android <package> | --no-android] [--desktop-loopback | --no-desktop] [--events-uri <url|"">]
        [--first-party | --not-first-party]
  bun run setup app remove <appId> [--yes] [--no-walk]   (disable its clients first)
App ids are not final yet: use placeholders (e.g. net.ubuntusoftware.remyid.example); changing one is
\`update\` (keeps the clients) or \`remove\` + \`add\`.
--first-party marks the app's clients first party: an app you run yourself, whose ID tokens and
userinfo carry the staff claim. A new app starts without it, like any new client.`;

/** Flags that take a value (repeatable ones collect every value). */
const VALUE_FLAGS = new Set([
  "--name",
  "--ios",
  "--android",
  "--google-android",
  "--google-ios",
  "--sha1",
  "--client-id",
  "--events-uri",
]);

interface Parsed {
  positional: Array<string>;
  values: Map<string, Array<string>>;
  switches: Set<string>;
}

function split(argv: ReadonlyArray<string>): Parsed | string {
  const parsed: Parsed = { positional: [], values: new Map(), switches: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || (value.startsWith("--") && value !== "")) {
        return `${arg} needs a value.`;
      }
      parsed.values.set(arg, [...(parsed.values.get(arg) ?? []), value]);
      i++;
    } else if (arg.startsWith("--")) {
      parsed.switches.add(arg);
    } else {
      parsed.positional.push(arg);
    }
  }
  return parsed;
}

const KNOWN_SWITCHES = new Set([
  "--no-apple",
  "--apple",
  "--no-ios",
  "--no-android",
  "--desktop-loopback",
  "--desktop-deep-link",
  "--no-desktop",
  "--yes",
  "--no-walk",
  "--json",
  "--first-party",
  "--not-first-party",
]);

export function parseAppCommand(argv: ReadonlyArray<string>): AppCommand {
  const parsed = split(argv);
  if (typeof parsed === "string") {
    return { kind: "help", problem: parsed };
  }
  const unknown = [...parsed.switches].filter((s) => !KNOWN_SWITCHES.has(s));
  if (unknown.length > 0) {
    return { kind: "help", problem: `Unknown flag ${unknown.join(", ")}.` };
  }
  const [verb, rawId, ...extra] = parsed.positional;
  if (!verb || verb === "help") {
    return { kind: "help", problem: null };
  }
  if (verb === "list") {
    return { kind: "list" };
  }
  if (extra.length > 0) {
    return { kind: "help", problem: `Unexpected ${extra.join(" ")}.` };
  }
  const id = AppIdSchema.safeParse(rawId ?? "");
  if (!id.success) {
    return { kind: "help", problem: id.error.issues[0]?.message ?? "Give the app id." };
  }
  const one = (flag: string) => parsed.values.get(flag)?.at(-1);
  const all = (flag: string) => parsed.values.get(flag) ?? [];
  const on = (flag: string) => parsed.switches.has(flag);
  const walk = !on("--no-walk");
  if (on("--first-party") && on("--not-first-party")) {
    return { kind: "help", problem: "Choose one of --first-party and --not-first-party." };
  }
  const firstParty = on("--first-party") ? true : on("--not-first-party") ? false : undefined;
  const desktop = on("--desktop-loopback")
    ? { loopback: true }
    : on("--desktop-deep-link")
      ? { loopback: false }
      : undefined;

  if (verb === "check") {
    return { kind: "check", id: id.data };
  }
  if (verb === "remove") {
    return { kind: "remove", id: id.data, yes: on("--yes"), walk };
  }
  if (verb === "add") {
    const name = one("--name");
    if (!name) {
      return { kind: "help", problem: "add needs --name <name>." };
    }
    const ios = one("--ios");
    const android = one("--android");
    const input: z.input<typeof AddAppInputSchema> = {
      id: id.data,
      name,
      native: {
        ...(one("--client-id") ? { clientId: one("--client-id") } : null),
        ...(one("--events-uri") ? { eventsUri: one("--events-uri") } : null),
        ...(ios
          ? {
              ios: {
                bundleId: ios,
                apple: !on("--no-apple"),
                ...(one("--google-ios") ? { googleIosClientId: one("--google-ios") } : null),
              },
            }
          : null),
        ...(android
          ? {
              android: {
                packageName: android,
                googleClientIds: all("--google-android"),
                certSha1s: all("--sha1"),
              },
            }
          : null),
        ...(desktop ? { desktop } : null),
      },
      ...(firstParty === undefined ? null : { firstParty }),
    };
    const checked = AddAppInputSchema.safeParse(input);
    return checked.success
      ? { kind: "add", input, walk }
      : { kind: "help", problem: checked.error.issues.map((i) => i.message).join(" ") };
  }
  if (verb === "update") {
    const ios = one("--ios");
    const android = one("--android");
    const input: z.input<typeof UpdateAppInputSchema> = { id: id.data };
    if (one("--name")) {
      input.name = one("--name");
    }
    if (on("--no-ios")) {
      input.ios = null;
    } else if (ios) {
      input.ios = {
        bundleId: ios,
        apple: !on("--no-apple"),
        ...(one("--google-ios") ? { googleIosClientId: one("--google-ios") } : null),
      };
    } else if (on("--apple") || on("--no-apple")) {
      return {
        kind: "help",
        problem: "--apple/--no-apple go with --ios <bundle id> (the bundle id stays the same).",
      };
    }
    if (on("--no-android")) {
      input.android = null;
    } else if (android) {
      input.android = {
        packageName: android,
        googleClientIds: all("--google-android"),
        certSha1s: all("--sha1"),
      };
    }
    if (on("--no-desktop")) {
      input.desktop = null;
    } else if (desktop) {
      input.desktop = desktop;
    }
    const events = parsed.values.get("--events-uri");
    if (events) {
      input.eventsUri = events.at(-1);
    }
    if (firstParty !== undefined) {
      input.firstParty = firstParty;
    }
    if (Object.keys(input).length === 1) {
      return { kind: "help", problem: "update needs at least one change." };
    }
    const checked = UpdateAppInputSchema.safeParse(input);
    return checked.success
      ? { kind: "update", input, walk }
      : { kind: "help", problem: checked.error.issues.map((i) => i.message).join(" ") };
  }
  return { kind: "help", problem: `Unknown command ${verb}.` };
}
