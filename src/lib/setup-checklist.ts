// Single source of truth for the setup checklist, shared by:
//   - CLI:  `bun run setup` / `bun run doctor` (cli/setup.ts)
//   - Web:  /admin/setup, via the oRPC `setup.status` handler (src/app/router.ts)
//   - MCP:  the `setup_status` tool (same oRPC handler)
// Each side fills in status/detail from what it can observe (CLI: NodeWarden + Worker secret names +
// live probes; Worker: its own env + D1). Item ids, order, labels, tiers, group titles, status words,
// fix commands, next-action choice and progress counting live ONLY here, so CLI and Web cannot drift.

export const SETUP_STATUSES = ["ok", "missing", "drifted", "warn"] as const;
export type SetupStatusWord = (typeof SETUP_STATUSES)[number];

/** Human words for each status. CLI prints them as [badges], the web as status labels. */
export const SETUP_STATUS_LABEL: Record<SetupStatusWord, string> = {
  ok: "Ready",
  missing: "Missing",
  drifted: "Drifted",
  warn: "Warning",
};

export const SETUP_TIERS = ["required", "optional"] as const;
export type SetupTier = (typeof SETUP_TIERS)[number];

export const SETUP_TIER_TITLE: Record<SetupTier, string> = {
  required: "Required",
  optional: "Optional providers & integrations",
};

/** Email OTP row detail: a D1 switch the Worker reads (src/lib/settings.ts). */
export const EMAIL_OTP_DETAIL = {
  on: "Enabled (6-digit passwordless sign-in)",
  off: "Turned off: email codes are rejected",
} as const;

/** Read-only drift check between NodeWarden and the Worker; only the CLI can see NodeWarden. */
export const DOCTOR_COMMAND = "bun run doctor";
/** Interactive hub that saves secrets to NodeWarden and syncs them to the Worker. */
export const SETUP_COMMAND = "bun run setup";

/**
 * Where an item can be removed (so admins and agents can undo setup and prove the wizard works).
 * Removal undoes the provider side too (Google OAuth client, Apple Services ID and key, Turnstile
 * widget): see removalGuide() in src/lib/setup-providers.ts.
 * - "server": the Worker can do it itself (Web Remove button, `setup_remove` MCP tool, CLI);
 * - "terminal": it lives in Worker secrets + NodeWarden, which only an admin's terminal can change
 *   (`bun run setup <item> -- --remove`); Web and MCP hand that command to a person or agent;
 * - "none": not removable (no item uses it today; kept so the contract stays additive).
 */
export const SETUP_REMOVE_VIA = ["server", "terminal", "none"] as const;
export type SetupRemoveVia = (typeof SETUP_REMOVE_VIA)[number];

/**
 * How a removed item is set up again (oRPC `setup.restore`, MCP `setup_restore`, Web "Turn back on"):
 * - "server": the Worker restores it itself (email codes back on); the CLI's `command` calls the
 *   same procedure through the signed client, so it works even when nobody can sign in;
 * - "terminal": it needs values saved in NodeWarden (Worker secrets, the MCP client secret), so
 *   Web and MCP hand over the item's `command`.
 */
export const SETUP_RESTORE_VIA = ["server", "terminal"] as const;
export type SetupRestoreVia = (typeof SETUP_RESTORE_VIA)[number];

export const SETUP_ITEMS = [
  {
    id: "email-otp",
    label: "Email OTP",
    tier: "required",
    command: "bun run setup email-otp",
    nextTitle: "Turn email sign-in codes back on",
    removeVia: "server",
    removeKeys: [],
    removeLabel: "Turn off",
    removeNote:
      "Turns 6-digit email codes off: /sign-in hides the email form and the Worker rejects code requests. Unless Google or Apple sign-in works for an ADMIN_EMAILS address, this also locks you out of the web admin; bun run setup email-otp in a terminal always turns them back on.",
    restoreVia: "server",
    restoreLabel: "Turn back on",
    restoreNote: "Turns 6-digit email codes back on (the Worker does it, no terminal needed).",
  },
  {
    id: "core-secrets",
    label: "Core secrets (auth + admins)",
    tier: "required",
    command: "bun run setup secrets",
    nextTitle: "Set core secrets",
    removeVia: "terminal",
    removeKeys: ["BETTER_AUTH_SECRET", "ADMIN_EMAILS"],
    removeLabel: "Remove",
    removeNote:
      "Deletes BETTER_AUTH_SECRET and ADMIN_EMAILS from the Worker (and NodeWarden, unless --keep-vault). Until they are back the Worker refuses every request: sign-in, the admin pages, MCP and the signed CLI are down. With --keep-vault, bun run setup secrets -- --sync restores the same values and nothing else changes. Otherwise bun run setup secrets makes a NEW secret and asks for ADMIN_EMAILS: everyone is signed out, and every signing key is expired first (they are encrypted with the old secret), so new tokens get a new key while /jwks keeps the old public keys for 30 days. OAuth clients keep working (their secrets are stored as hashes): no app needs a new client secret.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Run bun run setup secrets -- --sync if NodeWarden kept the values (--keep-vault): nothing else changes. Otherwise bun run setup secrets: a new secret signs everyone out and expires every signing key first; OAuth clients keep working.",
  },
  {
    id: "turnstile",
    label: "Turnstile bot check",
    tier: "required",
    command: "bun run setup turnstile",
    nextTitle: "Enable Turnstile bot protection",
    removeVia: "terminal",
    removeKeys: ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"],
    removeLabel: "Remove",
    removeNote:
      "Deletes the remy-id Turnstile widget in Cloudflare and removes both keys from the Worker and NodeWarden; sign-in runs without the bot check.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote: "Its keys go to Worker secrets and NodeWarden: run the wizard in a terminal.",
  },
  {
    id: "google",
    label: "Google Sign-In",
    tier: "optional",
    command: "bun run setup google",
    nextTitle: "Connect Google Sign-In (optional)",
    removeVia: "terminal",
    removeKeys: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    removeLabel: "Remove",
    removeNote:
      "Deletes the OAuth client in Google Cloud (restorable for about 30 days), checks with Google that it is gone, then removes both values from the Worker and NodeWarden; the Google button disappears.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Its client ID and secret go to Worker secrets and NodeWarden: run the wizard in a terminal.",
  },
  {
    id: "apple",
    label: "Sign in with Apple",
    tier: "optional",
    command: "bun run setup apple",
    nextTitle: "Connect Sign in with Apple (optional)",
    removeVia: "terminal",
    removeKeys: ["APPLE_CLIENT_ID", "APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"],
    removeLabel: "Remove",
    removeNote:
      "Removes the Services ID and revokes the Sign in with Apple key in Apple Developer (the terminal waits until Apple refuses the Services ID), then removes the Services ID, Team ID, Key ID and key from the Worker and NodeWarden; the Apple button disappears (and so does Sign in with Apple in the apps: remove each app with bun run setup app remove).",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Its Services ID, Team ID, Key ID and .p8 key go to Worker secrets and NodeWarden: run the wizard in a terminal (with NodeWarden's copy kept, --sync puts them back).",
  },
  {
    id: "mcp",
    label: "MCP connector",
    tier: "optional",
    command: "bun run setup mcp",
    nextTitle: "Register a staff-only MCP client (optional)",
    removeVia: "server",
    removeKeys: ["MCP_CLIENT_ID", "MCP_CLIENT_SECRET"],
    removeLabel: "Remove",
    removeNote:
      "Deletes the MCP OAuth client with its consents and tokens, so connected MCP clients are signed out. The CLI also removes its NodeWarden copy.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Registers the client again and stores its new secret in NodeWarden, which only a terminal can do.",
  },
] as const satisfies ReadonlyArray<SetupItemSpec<string>>;

/** One checklist item as declared above. */
interface SetupItemSpec<Id extends string> {
  id: Id;
  label: string;
  tier: SetupTier;
  command: string | null;
  nextTitle: string | null;
  removeVia: SetupRemoveVia;
  /** Worker secret / NodeWarden names the terminal removes (all needed for the item to work). */
  removeKeys: ReadonlyArray<string>;
  /** Names the item may also have set (removed with it, but not needed to restore it). */
  optionalKeys?: ReadonlyArray<string>;
  /** Web button label for removal ("Turn off" for a switch). */
  removeLabel: string;
  removeNote: string;
  restoreVia: SetupRestoreVia;
  /** Web button label when the Worker can restore it. */
  restoreLabel: string;
  restoreNote: string;
}

export type SetupItemId = (typeof SETUP_ITEMS)[number]["id"];
/** An item with its rule fields widened (e.g. removeVia may be "none"), so callers check every case. */
export type SetupItem = SetupItemSpec<SetupItemId>;
export const SETUP_ITEM_IDS = SETUP_ITEMS.map((item) => item.id);

/** Items counted as "optional social providers" in progress. */
const SOCIAL_IDS: ReadonlySet<SetupItemId> = new Set<SetupItemId>(["google", "apple"]);

export interface SetupCheck {
  id: SetupItemId;
  label: string;
  tier: SetupTier;
  status: SetupStatusWord;
  /** Kept for existing consumers (smoke check, MCP clients): status === "ok". */
  done: boolean;
  detail: string;
  /** Fix command, or null when nothing to do. */
  command: string | null;
  removeVia: SetupRemoveVia;
  /** Terminal command that removes the item (also works for "server" items), or null. */
  removeCommand: string | null;
  /** How to set it up again after removal: by the Worker (setup.restore) or from a terminal. */
  restoreVia: SetupRestoreVia;
}

/** `bun run setup <item> -- --remove`, or null when the item can't be removed. */
export function removeCommand(id: SetupItemId): string | null {
  const item = setupItem(id);
  return item.removeVia === "none" || !item.command ? null : `${item.command} -- --remove`;
}

export function setupItem(id: SetupItemId): SetupItem {
  const item = SETUP_ITEMS.find((candidate) => candidate.id === id);
  if (!item) {
    throw new Error(`Unknown setup item: ${id}`);
  }
  return item;
}

/**
 * Builds one checklist row. `command` defaults to the item's fix command; pass a string to override
 * (e.g. `-- --wizard`, `bun run deploy`). Rows that are ok never carry a command.
 */
export function setupCheck(
  id: SetupItemId,
  status: SetupStatusWord,
  detail: string,
  command?: string | null,
): SetupCheck {
  const item = setupItem(id);
  return {
    id,
    label: item.label,
    tier: item.tier,
    status,
    done: status === "ok",
    detail,
    command: status === "ok" ? null : command === undefined ? item.command : command,
    removeVia: item.removeVia,
    removeCommand: removeCommand(id),
    restoreVia: item.restoreVia,
  };
}

/** Puts rows in canonical order (the order of SETUP_ITEMS), whatever order they were built in. */
export function orderChecks(checks: ReadonlyArray<SetupCheck>): Array<SetupCheck> {
  return [...checks].sort((a, b) => SETUP_ITEM_IDS.indexOf(a.id) - SETUP_ITEM_IDS.indexOf(b.id));
}

/** Status of an id/secret pair as seen from ONE place (e.g. the Worker's own env). */
export function pairStatus(
  keys: readonly [string, string],
  present: readonly [boolean, boolean],
): { status: SetupStatusWord; missing: Array<string> } {
  const missing = keys.filter((_, i) => !present[i]);
  if (missing.length === 0) {
    return { status: "ok", missing };
  }
  return { status: missing.length === keys.length ? "missing" : "drifted", missing };
}

export function setupProgress(checks: ReadonlyArray<SetupCheck>) {
  const required = checks.filter((c) => c.tier === "required");
  const social = checks.filter((c) => SOCIAL_IDS.has(c.id));
  return {
    requiredCompleted: required.filter((c) => c.done).length,
    requiredTotal: required.length,
    optionalCompleted: social.filter((c) => c.done).length,
    optionalTotal: social.length,
  };
}

/** Ready count per tier group, as shown in the group headings of both CLI and Web. */
export function tierCounts(
  checks: ReadonlyArray<{ tier: SetupTier; done: boolean }>,
  tier: SetupTier,
) {
  const rows = checks.filter((c) => c.tier === tier);
  return { ready: rows.filter((c) => c.done).length, total: rows.length };
}

const SEVERITY: Record<SetupStatusWord, number> = { warn: 0, drifted: 1, missing: 2, ok: 3 };

/** The one thing to do next: required before optional, then warn > drifted > missing, then list order. */
export function pickNextAction(
  checks: ReadonlyArray<SetupCheck>,
): { id: SetupItemId; title: string; reason: string; command: string } | null {
  const ordered = orderChecks(checks);
  const candidates = ordered
    .map((check, index) => ({ check, index }))
    .filter(({ check }) => check.status !== "ok" && check.command);
  candidates.sort(
    (a, b) =>
      SETUP_TIERS.indexOf(a.check.tier) - SETUP_TIERS.indexOf(b.check.tier) ||
      SEVERITY[a.check.status] - SEVERITY[b.check.status] ||
      a.index - b.index,
  );
  const first = candidates[0]?.check;
  if (!first?.command) {
    return null;
  }
  const item = setupItem(first.id);
  const title =
    first.status === "missing"
      ? (item.nextTitle ?? `Set up ${item.label}`)
      : first.status === "drifted"
        ? `Fix ${item.label}`
        : `Check ${item.label}`;
  return { id: first.id, title, reason: first.detail, command: first.command };
}
