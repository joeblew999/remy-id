// What `bun run setup:selftest` (cli/setup-selftest.ts) does with each setup item. No I/O here, so
// the safety rules are unit-tested (tests/setup-selftest.test.ts):
//   - the deployed target (production, or staging with `--target staging`) only with an explicit
//     --live, a local dev server only without it;
//   - provider items only ever take the gentle loop: Worker secrets go, the provider side (Google
//     OAuth client, Apple Services ID/key, Turnstile widget) and NodeWarden's copy stay, and
//     `-- --sync` puts the same values back. The selftest never deletes anything at a provider;
//   - core secrets (the whole Worker refuses requests until they're back) only with
//     --include-core-secrets, and last.
import { SETUP_ITEMS, setupItem } from "../src/lib/setup-checklist";
import type { SetupItemId } from "../src/lib/setup-checklist";
import type { CliScript } from "./runtime";
import { OPTIONAL_STEPS, parseWalkChoices } from "./setup-walk-plan";
import type { RemoveOptions } from "./setup-remove";

/** How an item is set up again after removal. */
export type SelftestRestore =
  /** `bun run setup email-otp` / `docs-try`: setup.restore through the signed oRPC client. */
  | { kind: "rpc" }
  /** `bun run setup mcp`: registers the client again and stores its new secret in NodeWarden. */
  | { kind: "mcp" }
  /** `bun cli/<script>.ts --sync`: pushes NodeWarden's kept values back to the Worker. */
  | { kind: "sync"; script: CliScript };

export interface SelftestStep {
  id: SetupItemId;
  label: string;
  remove: RemoveOptions;
  restore: SelftestRestore;
  /** The same steps as terminal commands, for people reading the table or JSON. */
  removeCommand: string;
  restoreCommand: string;
}

export interface SelftestSkip {
  id: SetupItemId;
  label: string;
  skip: string;
}

export type SelftestEntry = SelftestStep | SelftestSkip;

export function isSkip(entry: SelftestEntry): entry is SelftestSkip {
  return "skip" in entry;
}

export interface SelftestFlags {
  /** Run against the deployed target the runner picked (production or staging), not a dev server. */
  live: boolean;
  /**
   * The whole cycle on a non-production target: remove-all, the nothing-left check, the walk from
   * nothing, smoke (cli/setup-selftest.ts fromNothing).
   */
  fromNothing: boolean;
  yes: boolean;
  json: boolean;
  includeCoreSecrets: boolean;
  /** Only these items (`--only email-otp,mcp`); null for all. */
  only: ReadonlyArray<SetupItemId> | null;
}

/** Worker secrets go; the provider side and NodeWarden's copy stay, so `-- --sync` restores them. */
export const GENTLE_REMOVE: Readonly<RemoveOptions> = Object.freeze({
  yes: true,
  keepVault: true,
  keepProvider: true,
});

/** Server items: the Worker removes them itself (mcp also drops its NodeWarden copy). */
const SERVER_REMOVE: Readonly<RemoveOptions> = Object.freeze({
  yes: true,
  keepVault: false,
  keepProvider: true,
});

/** `--sync` scripts for items whose values NodeWarden keeps. */
const SYNC_SCRIPTS: Partial<Record<SetupItemId, CliScript>> = {
  "core-secrets": "setup-secrets",
  turnstile: "setup-turnstile",
  google: "setup-google",
  apple: "setup-apple",
  alerts: "setup-alerts",
};

export const SELFTEST_USAGE =
  "Usage: bun run setup:selftest -- [--live [--yes] [--include-core-secrets]] [--only <items>] [--json] [--target staging]\n       bun run setup:selftest -- --from-nothing --target staging [--yes] [--admin <emails>] [--with <steps> | --without <steps>] [--webhook <url>] [--delete-empty-worker]";

/** The walk's own flags --from-nothing hands it as they are: with a value, and switches. */
export const WALK_VALUE_FLAGS = ["--admin", "--with", "--without", "--webhook"] as const;
export const WALK_SWITCHES = [
  "--delete-empty-worker",
  "--skip-preflight",
  "--onboard-email",
] as const;

/** The walk's flags in `argv`, in order, for --from-nothing to hand to the walk. */
export function walkArgsOf(argv: ReadonlyArray<string>): Array<string> {
  const out: Array<string> = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const value = argv[i + 1];
    if ((WALK_VALUE_FLAGS as ReadonlyArray<string>).includes(arg) && value !== undefined) {
      out.push(arg, value);
      i++;
    } else if ((WALK_SWITCHES as ReadonlyArray<string>).includes(arg)) {
      out.push(arg);
    }
  }
  return out;
}

/**
 * What --from-nothing hands the walk, worked out before anything is removed. The walk rebuilds with
 * the staff list the environment had (its ADMIN_EMAILS, which remove-all takes out of the store),
 * unless --admin names others, and onboards again the sending subdomain remove-all took away
 * (--onboard-email). With no terminal every optional step must be answered up front, so the cycle
 * never stops half-way, with the environment gone, for a question it could have had answered.
 */
export function fromNothingWalkArgs(
  walkArgs: ReadonlyArray<string>,
  had: { adminEmails: string | undefined; terminal: boolean },
): { args: Array<string> } | { error: string } {
  const args = [...walkArgs];
  const valueOf = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    return at === -1 ? undefined : args[at + 1];
  };
  if (valueOf("--admin") === undefined) {
    const admins = had.adminEmails?.trim();
    if (admins) {
      args.push("--admin", admins);
    } else if (!had.terminal) {
      return {
        error:
          "The environment has no staff list (ADMIN_EMAILS) to rebuild with, and there is no terminal to ask in: pass --admin <emails>. Nothing was removed.",
      };
    }
  }
  if (!args.includes("--onboard-email")) {
    args.push("--onboard-email");
  }
  if (!had.terminal) {
    const choices = parseWalkChoices(valueOf("--with"), valueOf("--without"));
    if ("error" in choices) {
      return choices;
    }
    const open = OPTIONAL_STEPS.filter((step) => choices[step] === undefined);
    if (open.length > 0) {
      return {
        error: `No terminal to answer the walk's optional steps (${open.join(", ")}): answer them up front with --with <steps> or --without <steps>. Nothing was removed.`,
      };
    }
  }
  return { args };
}

/** Parses the selftest's flags; unknown flags are an error (a typo must not change the target). */
export function parseSelftestArgs(argv: ReadonlyArray<string>): SelftestFlags | { error: string } {
  const flags: SelftestFlags = {
    live: false,
    fromNothing: false,
    yes: false,
    json: false,
    includeCoreSecrets: false,
    only: null,
  };
  let walkFlag: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    } else if (arg === "--live") {
      flags.live = true;
    } else if (arg === "--from-nothing") {
      flags.fromNothing = true;
    } else if ((WALK_VALUE_FLAGS as ReadonlyArray<string>).includes(arg)) {
      // The walk's own flags (--from-nothing hands them to it as they are: walkArgsOf).
      walkFlag ??= arg;
      i++;
    } else if ((WALK_SWITCHES as ReadonlyArray<string>).includes(arg)) {
      walkFlag ??= arg;
    } else if (arg === "--yes") {
      flags.yes = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--include-core-secrets") {
      flags.includeCoreSecrets = true;
    } else if (arg === "--only" || arg.startsWith("--only=")) {
      const raw = arg === "--only" ? (argv[++i] ?? "") : arg.slice("--only=".length);
      const names = raw
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
        .map((name) => (name === "secrets" ? "core-secrets" : name));
      const known = new Set<string>(SETUP_ITEMS.map((item) => item.id));
      const unknown = names.filter((name) => !known.has(name));
      if (names.length === 0 || unknown.length > 0) {
        return {
          error: `--only needs item ids from: ${[...known].join(", ")}${unknown.length > 0 ? ` (unknown: ${unknown.join(", ")})` : ""}`,
        };
      }
      flags.only = names.filter((name): name is SetupItemId => known.has(name));
    } else {
      return { error: `Unknown flag: ${arg}\n${SELFTEST_USAGE}` };
    }
  }
  if (flags.includeCoreSecrets && !flags.live) {
    return { error: "--include-core-secrets only applies with --live" };
  }
  if (walkFlag && !flags.fromNothing) {
    return {
      error: `${walkFlag} is the walk's: it applies only with --from-nothing\n${SELFTEST_USAGE}`,
    };
  }
  if (flags.fromNothing && (flags.live || flags.only || flags.includeCoreSecrets || flags.json)) {
    return {
      error: `--from-nothing runs the whole cycle: it takes only --yes and the walk's ${[...WALK_VALUE_FLAGS, ...WALK_SWITCHES].join(", ")}`,
    };
  }
  return flags;
}

/** Refuses a run whose flags and origin disagree, so a deployed target is never hit by accident. */
export function targetError(
  flags: Pick<SelftestFlags, "live">,
  origin: string,
  originIsDeployed: boolean,
  targetName: string,
): string | null {
  if (originIsDeployed && !flags.live) {
    return `This would run against ${targetName} (${origin}). Pass --live to do that, or set REMY_ID_URL=http://localhost:5174 for the local dev server.`;
  }
  if (!originIsDeployed && flags.live) {
    return `--live, but REMY_ID_URL points at ${origin}: unset REMY_ID_URL to run on ${targetName}.`;
  }
  return null;
}

/** The `bun run setup <arg>` word for an item. */
function setupArg(id: SetupItemId): string {
  return id === "core-secrets" ? "secrets" : id;
}

/** What the selftest does with each item, in run order (core secrets last: they take the Worker down). */
export function planSelftest(
  flags: Pick<SelftestFlags, "live" | "includeCoreSecrets" | "only">,
): Array<SelftestEntry> {
  const ids = [
    ...SETUP_ITEMS.map((item) => item.id).filter((id) => id !== "core-secrets"),
    "core-secrets" as const,
  ].filter((id) => flags.only === null || flags.only.includes(id));
  return ids.map((id): SelftestEntry => {
    const item = setupItem(id);
    const arg = setupArg(id);
    if (item.removeVia === "server") {
      return {
        id,
        label: item.label,
        remove: SERVER_REMOVE,
        restore: id === "mcp" ? { kind: "mcp" } : { kind: "rpc" },
        removeCommand: `bun run setup ${arg} -- --remove --yes`,
        restoreCommand: item.command ?? `bun run setup ${arg}`,
      };
    }
    if (!flags.live) {
      return {
        id,
        label: item.label,
        skip: "deployed target only (Worker secrets + the vault): run with --live",
      };
    }
    if (id === "core-secrets" && !flags.includeCoreSecrets) {
      return {
        id,
        label: item.label,
        skip: "takes the whole Worker down for a few seconds: add --include-core-secrets",
      };
    }
    const script = SYNC_SCRIPTS[id];
    if (item.removeVia !== "terminal" || !script) {
      return { id, label: item.label, skip: "no gentle loop for this item" };
    }
    const keep = id === "core-secrets" ? "--keep-vault" : "--keep-provider --keep-vault";
    return {
      id,
      label: item.label,
      remove: GENTLE_REMOVE,
      restore: { kind: "sync", script },
      removeCommand: `bun run setup ${arg} -- --remove --yes ${keep}`,
      restoreCommand: `bun run setup ${arg} -- --sync`,
    };
  });
}
