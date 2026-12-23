// What `bun run setup:selftest` (cli/setup-selftest.ts) does with each setup item. No I/O here, so
// the safety rules are unit-tested (tests/setup-selftest.test.ts):
//   - production only with an explicit --production, local only against a non-production origin;
//   - provider items only ever take the gentle loop: Worker secrets go, the provider side (Google
//     OAuth client, Apple Services ID/key, Turnstile widget) and NodeWarden's copy stay, and
//     `-- --sync` puts the same values back. The selftest never deletes anything at a provider;
//   - core secrets (the whole Worker refuses requests until they're back) only with
//     --include-core-secrets, and last.
import { SETUP_ITEMS, setupItem } from "../src/lib/setup-checklist";
import type { SetupItemId } from "../src/lib/setup-checklist";
import type { RemoveOptions } from "./setup-remove";

/** How an item is set up again after removal. */
export type SelftestRestore =
  /** `bun run setup email-otp`: setup.restore through the signed oRPC client. */
  | { kind: "rpc" }
  /** `bun run setup mcp`: registers the client again and stores its new secret in NodeWarden. */
  | { kind: "mcp" }
  /** `bun <script> --sync`: pushes NodeWarden's kept values back to the Worker. */
  | { kind: "sync"; script: string };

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
  production: boolean;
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
const SYNC_SCRIPTS: Partial<Record<SetupItemId, string>> = {
  "core-secrets": "cli/setup-secrets.ts",
  turnstile: "cli/setup-turnstile.ts",
  google: "cli/setup-google.ts",
  apple: "cli/setup-apple.ts",
};

export const SELFTEST_USAGE =
  "Usage: bun run setup:selftest [-- --production [--yes] [--include-core-secrets]] [--only <items>] [--json]";

/** Parses the selftest's flags; unknown flags are an error (a typo must not change the target). */
export function parseSelftestArgs(argv: ReadonlyArray<string>): SelftestFlags | { error: string } {
  const flags: SelftestFlags = {
    production: false,
    yes: false,
    json: false,
    includeCoreSecrets: false,
    only: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    } else if (arg === "--production") {
      flags.production = true;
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
  if (flags.includeCoreSecrets && !flags.production) {
    return { error: "--include-core-secrets only applies with --production" };
  }
  return flags;
}

/** Refuses a run whose flags and origin disagree, so production is never hit by accident. */
export function targetError(
  flags: Pick<SelftestFlags, "production">,
  origin: string,
  originIsProduction: boolean,
): string | null {
  if (originIsProduction && !flags.production) {
    return `This would run against production (${origin}). Pass --production to do that, or set REMY_ID_URL=http://localhost:5174 for the local dev server.`;
  }
  if (!originIsProduction && flags.production) {
    return `--production, but REMY_ID_URL points at ${origin}: unset REMY_ID_URL to target production.`;
  }
  return null;
}

/** The `bun run setup <arg>` word for an item. */
function setupArg(id: SetupItemId): string {
  return id === "core-secrets" ? "secrets" : id;
}

/** What the selftest does with each item, in run order (core secrets last: they take the Worker down). */
export function planSelftest(
  flags: Pick<SelftestFlags, "production" | "includeCoreSecrets" | "only">,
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
    if (!flags.production) {
      return {
        id,
        label: item.label,
        skip: "production only (Worker secrets + NodeWarden): run with --production",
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
