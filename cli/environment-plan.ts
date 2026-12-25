// A whole environment, from nothing to fully set up and back to nothing: the order of the Setup
// CLI's walk (`bun run setup`) and of remove-all (`bun run setup -- --remove-all`), which runs every
// item's own remove in the reverse order. Pure: the effects come from cli/remove-all.ts (and fakes
// in tests/environment.test.ts).
import type { DeployTarget } from "../src/lib/deploy-targets";
import type { Leftover, StepReport } from "./environment";
import { vaultWords } from "./vault-words";
import type { VaultWords } from "./vault-words";

/**
 * The walk, in order. Steps without a remove (the vault check, smoke) only look; `apps` are added
 * one at a time with `bun run setup app add` after the walk, and removed first.
 */
export const ENVIRONMENT_SETUP_ORDER = [
  "vault",
  "email",
  "deploy",
  "core-secrets",
  "email-otp",
  "turnstile",
  "google",
  "apple",
  "mcp",
  "cli",
  "access",
  "docs-try",
  "alerts",
  "apps",
  "smoke",
] as const;
export type EnvironmentStep = (typeof ENVIRONMENT_SETUP_ORDER)[number];

/** Steps that only look (nothing to remove). */
const LOOK_ONLY = ["vault", "smoke"] as const;
export type RemovableStep = Exclude<EnvironmentStep, (typeof LOOK_ONLY)[number]>;

function removable(step: EnvironmentStep): step is RemovableStep {
  return !(LOOK_ONLY as ReadonlyArray<string>).includes(step);
}

/** Every step that has a remove, in the order remove-all runs them: the walk's, reversed. */
export const ENVIRONMENT_REMOVE_ORDER: ReadonlyArray<RemovableStep> =
  ENVIRONMENT_SETUP_ORDER.filter(removable).reverse();

/** What each remove takes away on this target (the list remove-all shows before it asks). */
export function removeAllList(
  target: DeployTarget,
  options: { keepData: boolean; vault?: VaultWords },
): Array<{ id: RemovableStep; line: string }> {
  const vault = options.vault ?? vaultWords("nodewarden", target);
  const lines: Record<RemovableStep, string> = {
    apps: `apps: every registered app (its OAuth clients and tokens)${options.keepData ? " — kept with the data" : ""}`,
    alerts: `alert webhook: ALERT_WEBHOOK_URL and ALERT_WEBHOOK_SECRET off the Worker and out of ${vault.place}`,
    access: `Cloudflare Access: ACCESS_* off the Worker, the "${target.worker} staff" application and policies, the ${target.worker}-cli service token, CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (${vault.place})`,
    cli: `command-line sign-in: the ${target.worker}-cli OAuth client with its tokens, and this computer's sign-in file`,
    mcp: `MCP: the remy-id-mcp client (and MCP_CLIENT_ID, MCP_CLIENT_SECRET if an older setup left them in ${vault.place})`,
    "docs-try": "try-it page: the remy-id-docs-try client /docs/try signs in with (no secret)",
    apple: `Apple: the Worker's Apple values, ${vault.name}'s copies, then the Services ID and key in Apple's console (walked)`,
    google: `Google: the ${target.worker} OAuth client (walked in Google Cloud), GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET`,
    turnstile: `Turnstile: the "${target.worker}" widget, TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY`,
    "email-otp": `email codes: switched off${options.keepData ? " — kept with the data" : " (gone with the database anyway)"}`,
    "core-secrets": `core secrets: BETTER_AUTH_SECRET, ADMIN_EMAILS (and profile values) off the Worker; ${vault.name}'s copies to ${vault.removedTo}`,
    deploy: `first deploy: Worker ${target.worker} (crons, workers.dev), domain ${target.host}, queues ${target.queues.join(", ")}, KV ${target.kvTitle}, ${options.keepData ? `D1 ${target.database.name} KEPT (--keep-data)` : `D1 ${target.database.name} with every row`}`,
    email: `email sending: ${target.host} (sending off, its DNS records deleted)`,
  };
  return ENVIRONMENT_REMOVE_ORDER.map((id) => ({ id, line: lines[id] }));
}

export interface RemoveAllEffects {
  say(line: string): void;
  /** Asks a person; "" when there is no terminal. */
  ask(prompt: string): Promise<string>;
  /** Runs one item's own remove (the same code as `bun run setup <item> -- --remove`). */
  removeItem(id: RemovableStep): Promise<Array<StepReport>>;
  /** The nothing-left check: everything of the target still in Cloudflare, the vault or providers. */
  leftovers(): Promise<Array<Leftover>>;
  /**
   * Backs the D1 database up before its data is removed (cli/backup.ts); absent with
   * `--no-backup`. A failed backup stops remove-all with nothing removed.
   */
  backup?(): Promise<{ ok: true; detail: string } | { ok: false; problem: string }>;
}

export interface RemoveAllResult {
  readonly ok: boolean;
  readonly refused?: string;
  readonly ran: Array<RemovableStep>;
  readonly steps: Array<StepReport>;
  readonly leftovers: Array<Leftover>;
}

/**
 * Removes a whole environment: shows the list, asks for the target's address (`yes` skips only
 * that), runs each item's remove in reverse order (a failure is reported and the rest still run),
 * then checks that nothing is left. A protected environment (remy-id.instance.json) is refused
 * outright, with no flag to override: only its `protected` setting, changed by its operator.
 */
export async function removeAll(
  target: DeployTarget,
  effects: RemoveAllEffects,
  options: { yes: boolean; keepData: boolean; vault?: VaultWords },
): Promise<RemoveAllResult> {
  const vault = options.vault ?? vaultWords("nodewarden", target);
  const none = { ran: [], steps: [], leftovers: [] };
  if (target.protected) {
    const refused = `remove-all refuses ${target.name}, with no flag to override: it is protected (remy-id.instance.json), so it is never removed by a script.`;
    effects.say(refused);
    return { ok: false, refused, ...none };
  }
  effects.say(`\nRemove the whole ${target.name} environment (${target.host}), newest first:`);
  for (const [index, entry] of removeAllList(target, options).entries()) {
    effects.say(`  ${String(index + 1).padStart(2)}. ${entry.line}`);
  }
  effects.say(
    `  Left as they are: the Analytics Engine dataset (can't be deleted; counts only, kept 3 months), Workers Logs (kept 7 days), the removed vault values in ${vault.removedTo}.`,
  );
  if (!options.yes) {
    const answer = await effects.ask(
      `\nType the environment's address (${target.host}) to remove it: `,
    );
    if (answer.trim().toLowerCase() !== target.host) {
      const refused = "Cancelled: nothing removed.";
      effects.say(refused);
      return { ok: false, refused, ...none };
    }
  }
  // Its data first goes to a file, unless it is kept or the operator said not to.
  if (!options.keepData && effects.backup) {
    effects.say(`\n── backup ──`);
    const backup = await effects.backup();
    if (!backup.ok) {
      const refused = `The backup failed (${backup.problem}): nothing removed. Run it again, or pass --no-backup to remove without one.`;
      effects.say(refused);
      return { ok: false, refused, ...none };
    }
    effects.say(`ok   ${backup.detail}`);
  }
  const ran: Array<RemovableStep> = [];
  const steps: Array<StepReport> = [];
  for (const id of ENVIRONMENT_REMOVE_ORDER) {
    effects.say(`\n── ${id} ──`);
    ran.push(id);
    try {
      steps.push(...(await effects.removeItem(id)));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      steps.push({ what: id, outcome: "failed", detail });
      effects.say(`FAIL ${id}: ${detail}`);
    }
  }
  effects.say(`\n── nothing left? ──`);
  const leftovers = await effects.leftovers();
  const unexpected = leftovers.filter((left) => !left.expected);
  for (const left of leftovers) {
    effects.say(`${left.expected ? "--  " : "LEFT"} ${left.where}: ${left.what}`);
  }
  const failed = steps.filter((step) => step.outcome === "failed");
  const ok = failed.length === 0 && unexpected.length === 0;
  effects.say(
    ok
      ? `\nok   nothing of ${target.name} is left (only what can't be deleted, listed above)`
      : `\nFAIL ${unexpected.length} left, ${failed.length} failed: run it again (it only removes what is still there), or remove those by hand`,
  );
  return { ok, ran, steps, leftovers };
}
