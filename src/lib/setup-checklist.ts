// Single source of truth for the setup checklist, shared by:
//   - CLI:  `bun run setup` / `bun run doctor` (cli/setup.ts)
//   - Web:  /admin/setup, via the oRPC `setup.status` handler (src/app/router.ts)
//   - MCP:  the `setup_status` tool (same oRPC handler)
// Each side fills in status/detail from what it can observe (CLI: the secrets store + Worker secret names +
// live probes; Worker: its own env + D1). Item ids, order, labels, tiers, group titles, status words,
// fix commands, next-action choice and progress counting live ONLY here, so CLI and Web cannot drift.

export const SETUP_STATUSES = ["ok", "missing", "drifted", "warn"] as const;
export type SetupStatusWord = (typeof SETUP_STATUSES)[number];

/** Human words for each status. CLI prints them as [badges], the web as status labels. */
export const SETUP_STATUS_LABEL: Record<SetupStatusWord, string> = {
  ok: "Ready",
  missing: "Not set up",
  drifted: "Out of sync",
  warn: "Needs attention",
};

export const SETUP_TIERS = ["required", "optional"] as const;
export type SetupTier = (typeof SETUP_TIERS)[number];

export const SETUP_TIER_TITLE: Record<SetupTier, string> = {
  required: "Required",
  optional: "Optional sign-in methods and integrations",
};

/** Email OTP row detail: a D1 switch the Worker reads (src/lib/settings.ts). */
export const EMAIL_OTP_DETAIL = {
  on: "On: people sign in with a 6-digit code sent by email",
  off: "Turned off: email sign-in codes are refused",
} as const;

/** Read-only drift check between the secrets store and the Worker; only the CLI can see the store. */
export const DOCTOR_COMMAND = "bun run doctor";
/** Interactive hub that saves secrets to the secrets store and syncs them to the Worker. */
export const SETUP_COMMAND = "bun run setup";

/**
 * Where an item can be removed (so admins and agents can undo setup and prove the wizard works).
 * Removal undoes the provider side too (Google OAuth client, Apple Services ID and key, Turnstile
 * widget): see removalGuide() in src/lib/setup-providers.ts.
 * - "server": the Worker can do it itself (Web Remove button, `setup_remove` MCP tool, CLI);
 * - "terminal": it lives in Worker secrets + the secrets store, which only an admin's terminal can change
 *   (`bun run setup <item> -- --remove`); Web and MCP hand that command to a person or agent;
 * - "none": not removable (no item uses it today; kept so the contract stays additive).
 */
export const SETUP_REMOVE_VIA = ["server", "terminal", "none"] as const;
export type SetupRemoveVia = (typeof SETUP_REMOVE_VIA)[number];

/**
 * How a removed item is set up again (oRPC `setup.restore`, MCP `setup_restore`, Web "Turn back on"):
 * - "server": the Worker restores it itself (email codes back on); the CLI's `command` calls the
 *   same procedure through the signed client, so it works even when nobody can sign in;
 * - "terminal": it needs values saved in the secrets store (Worker secrets, the MCP client secret), so
 *   Web and MCP hand over the item's `command`.
 */
export const SETUP_RESTORE_VIA = ["server", "terminal"] as const;
export type SetupRestoreVia = (typeof SETUP_RESTORE_VIA)[number];

export const SETUP_ITEMS = [
  {
    id: "email-otp",
    label: "Email sign-in codes",
    tier: "required",
    command: "bun run setup email-otp",
    nextTitle: "Turn email sign-in codes back on",
    removeVia: "server",
    removeKeys: [],
    removeLabel: "Turn off",
    removeNote:
      "Turns off 6-digit email sign-in codes: /sign-in hides the email form and the Worker refuses code requests. Unless Google or Apple sign-in works for an address in ADMIN_EMAILS, this also locks staff out of the admin pages. To turn codes back on from a terminal at any time, run `bun run setup email-otp`.",
    restoreVia: "server",
    restoreLabel: "Turn back on",
    restoreNote:
      "Turns 6-digit email sign-in codes back on. The Worker does this itself; no terminal is needed.",
  },
  {
    id: "core-secrets",
    label: "Core secrets (sign-in and staff list)",
    tier: "required",
    command: "bun run setup secrets",
    nextTitle: "Set core secrets",
    removeVia: "terminal",
    removeKeys: ["BETTER_AUTH_SECRET", "ADMIN_EMAILS"],
    removeLabel: "Remove",
    removeNote:
      "Deletes BETTER_AUTH_SECRET and ADMIN_EMAILS from the Worker, and from the secrets store unless you pass --keep-vault. Until they are back, the Worker refuses every request: sign-in, the admin pages, MCP and the signed CLI stop working. If you kept the stored copy (--keep-vault), run `bun run setup secrets -- --sync` to restore the same values; nothing else changes. Otherwise `bun run setup secrets` creates a new secret and asks for ADMIN_EMAILS. Everyone is signed out, and every signing key is expired first (they are encrypted with the old secret), so new tokens get a new key while /jwks keeps the old public keys for 30 days. OAuth clients keep working because their secrets are stored as hashes, so no app needs a new client secret.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "If the secrets store kept the values (--keep-vault), run `bun run setup secrets -- --sync`; nothing else changes. Otherwise run `bun run setup secrets`: a new secret signs everyone out and expires every signing key first. OAuth clients keep working.",
  },
  {
    id: "turnstile",
    label: "Turnstile bot check",
    tier: "required",
    command: "bun run setup turnstile",
    nextTitle: "Turn on Turnstile bot protection",
    removeVia: "terminal",
    removeKeys: ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"],
    removeLabel: "Remove",
    removeNote:
      "Deletes the remy-id Turnstile widget in Cloudflare and removes both keys from the Worker, and from the secrets store if an earlier setup kept them there. Sign-in then works without the bot check.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Its keys are read back from its Cloudflare widget and kept in Worker secrets, so it is set up again from a terminal: run `bun run setup turnstile`.",
  },
  {
    id: "google",
    label: "Sign in with Google",
    tier: "optional",
    command: "bun run setup google",
    nextTitle: "Connect Sign in with Google (optional)",
    removeVia: "terminal",
    removeKeys: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    removeLabel: "Remove",
    removeNote:
      "Deletes the OAuth client in Google Cloud (it can be restored for about 30 days), checks with Google that it is gone, then removes both values from the Worker and the secrets store. The Google button disappears from /sign-in.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Its client ID and secret are kept in Worker secrets and the secrets store, so it is set up again from a terminal: run `bun run setup google`.",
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
      "Removes the Services ID and revokes the Sign in with Apple key in Apple Developer (the terminal waits until Apple refuses the Services ID), then removes the Services ID, Team ID, Key ID and key from the Worker and the secrets store. The Apple button disappears, and so does Sign in with Apple in the apps; to remove each app, run `bun run setup app remove`.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Its Services ID, Team ID, Key ID and .p8 key are kept in Worker secrets and the secrets store, so it is set up again from a terminal: run `bun run setup apple`. If the secrets store kept its copy, add `-- --sync` to put them back.",
  },
  {
    id: "mcp",
    label: "MCP connector",
    tier: "optional",
    command: "bun run setup mcp",
    nextTitle: "Register a staff-only MCP client (optional)",
    removeVia: "server",
    // A public client since stage 8: nothing in the secrets store. A target set up before keeps
    // these two (the old client's ID and secret) until `bun run setup mcp` or its remove deletes them.
    removeKeys: [],
    optionalKeys: ["MCP_CLIENT_ID", "MCP_CLIENT_SECRET"],
    removeLabel: "Remove",
    removeNote:
      "Deletes the MCP connector's OAuth client with its consents and tokens, so connected MCP clients are signed out.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Set it up again from a terminal with `bun run setup mcp`: it registers the client again with the scopes it may grant. Then connect with `bun run mcp:connect`.",
  },
  {
    // The command line's own sign-in (plans/product.md stage 8): staff sign in as themselves.
    id: "cli",
    label: "Command-line sign-in",
    tier: "optional",
    command: "bun run setup cli",
    nextTitle: "Let staff sign in to the command line as themselves (optional)",
    removeVia: "server",
    removeKeys: [],
    removeLabel: "Remove",
    removeNote:
      "Deletes the command line's OAuth client with its tokens, so everyone signed in with `bun run admin login` is signed out. Scripts signed with BETTER_AUTH_SECRET keep working.",
    restoreVia: "server",
    restoreLabel: "Set up again",
    restoreNote:
      "Registers the command line's OAuth client again. The Worker does this itself; staff then sign in with `bun run admin login`.",
  },
  {
    // Optional until proven on both targets (plans/admin-access.md), then required.
    id: "access",
    label: "Cloudflare Access in front of Admin",
    tier: "optional",
    command: "bun run setup access",
    nextTitle: "Put Cloudflare Access in front of the staff pages (optional)",
    removeVia: "terminal",
    // The Worker values (the check is off without them); the service token's copy in the secrets store goes too.
    removeKeys: ["ACCESS_CLI_CLIENT_ID", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD"],
    optionalKeys: ["CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"],
    removeLabel: "Remove",
    removeNote:
      "Takes ACCESS_AUD, ACCESS_TEAM_DOMAIN and ACCESS_CLI_CLIENT_ID off the Worker first, so it stops checking Access tokens, then deletes the Access application, its two policies and the CLI's service token in Cloudflare, and the token's copy in the secrets store. The staff pages are then protected by Remy ID's own sign-in alone. Only a terminal can do this: the Worker holds no token that could change its own protection.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Set it up again from a terminal with `bun run setup access`: it creates the Access application, its policies and a new service token, stores the token in the secrets store, and puts the Access values on the Worker last.",
  },
  {
    // The public client /docs/try signs in with (src/lib/docs-try.ts): no secret, so the Worker
    // registers and removes it itself.
    id: "docs-try",
    label: "Try-it page in the docs",
    tier: "optional",
    command: "bun run setup docs-try",
    nextTitle: "Register the client the docs' try-it page signs in with (optional)",
    removeVia: "server",
    removeKeys: [],
    removeLabel: "Remove",
    removeNote:
      "Deletes the public client /docs/try signs in with (remy-id-docs-try), with its consents and tokens. The page then says it isn't set up on this Remy ID.",
    restoreVia: "server",
    restoreLabel: "Set up",
    restoreNote:
      "Registers the public client /docs/try signs in with again: no secret, not first party, with the consent screen. The Worker does this itself; no terminal is needed.",
  },
  {
    // A second channel for the health job's alerts, beside the staff email (src/lib/alert-webhook-spec.ts).
    id: "alerts",
    label: "Alert webhook",
    tier: "optional",
    command: "bun run setup alerts",
    nextTitle: "Send health alerts to a webhook too (optional)",
    removeVia: "terminal",
    removeKeys: ["ALERT_WEBHOOK_URL", "ALERT_WEBHOOK_SECRET"],
    removeLabel: "Remove",
    removeNote:
      "Deletes ALERT_WEBHOOK_URL and ALERT_WEBHOOK_SECRET from the Worker and the secrets store. Health alerts then go by email to staff only, and alerts still waiting for a retry are dropped.",
    restoreVia: "terminal",
    restoreLabel: "Set up again",
    restoreNote:
      "Its URL and signing secret are kept in Worker secrets and the secrets store, so it is set up again from a terminal: run `bun run setup alerts -- --webhook <url>`. It makes a new signing secret unless the secrets store kept the old one (`-- --sync` puts that back).",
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
  /** Worker secret / secrets store names the terminal removes (all needed for the item to work). */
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
