// Single source of truth for remy-id's admin/setup API (oRPC contract + MCP tool metadata).
// Shared by the Admin Setup Guide UI (/admin/setup), MCP server (/api/mcp), smoke checks, and CLI tools.
// Secret *values* never cross this contract — only booleans, key names, public hints, URLs, and specs.
import { oc } from "@orpc/contract";
import { z } from "zod";
import {
  SETUP_ITEM_IDS,
  SETUP_REMOVE_VIA,
  SETUP_RESTORE_VIA,
  SETUP_STATUSES,
  SETUP_TIERS,
} from "../lib/setup-checklist";
import { SECRETS_STORE_KINDS } from "../lib/instance-schema";
import { MCP_CLIENT_STATES } from "../lib/setup-spec";
// Who may call each procedure (scopes in src/lib/scopes.ts) — see src/contract/access.ts.
import { anonymous, audits, requires } from "./access";
// Admin capabilities (clients, users, audit, keys) — see src/contract/admin.ts.
import { adminContract } from "./admin";
// Self-service /account procedures (the caller's own data) — see src/contract/account.ts.
import { accountContract } from "./account";
// What anyone may read (the sign-in page's config) — see src/contract/public.ts.
import { publicContract } from "./public";
// The "add app" item (Remy apps' phone and desktop sign-in) — see src/contract/apps.ts.
import { appsContract } from "./apps";
// Guide steps (setup.status, setup.remove, apps.*) — see src/contract/steps.ts.
import { CopyFieldSchema, SetupStepSchema } from "./steps";

export { CopyFieldSchema, SetupStepSchema };

export const ProviderIdSchema = z.enum(["google", "apple"]);
export const ProviderStateSchema = z.enum(["enabled", "partial", "not_configured", "planned"]);
export const ReadinessTierSchema = z.enum(SETUP_TIERS);
/** Shared CLI/Web status words (see src/lib/setup-checklist.ts). */
export const ReadinessStatusSchema = z.enum(SETUP_STATUSES);
export const SetupItemIdSchema = z.enum(SETUP_ITEM_IDS);
/** Where an item can be removed: by the Worker, from an admin's terminal, or not at all. */
export const SetupRemoveViaSchema = z.enum(SETUP_REMOVE_VIA);
/** How a removed item is set up again: by the Worker (setup.restore) or from an admin's terminal. */
export const SetupRestoreViaSchema = z.enum(SETUP_RESTORE_VIA);

export const ChecklistItemSchema = z.object({
  id: SetupItemIdSchema,
  label: z.string(),
  tier: ReadinessTierSchema,
  status: ReadinessStatusSchema,
  done: z.boolean(),
  detail: z.string(),
  command: z.string().nullable(),
  removeVia: SetupRemoveViaSchema,
  /** `bun run setup <item> -- --remove`, or null when not removable. */
  removeCommand: z.string().nullable(),
  /** "server": setup.restore brings it back · "terminal": run `command` (the item's wizard). */
  restoreVia: SetupRestoreViaSchema,
});

export const NextActionSchema = z.object({
  /** Checklist item this action fixes. */
  id: SetupItemIdSchema,
  title: z.string(),
  reason: z.string(),
  command: z.string(),
});

/**
 * Where the Setup CLI keeps this target's secrets: the instance's configured store (the Worker
 * can't see which one a CLI run used), its words for staff, and the target's place in it.
 */
export const SecretsStoreSchema = z.object({
  kind: z.enum(SECRETS_STORE_KINDS),
  label: z.string(),
  place: z.string(),
});

export const ProviderSetupSchema = z.object({
  id: ProviderIdSchema,
  name: z.string(),
  required: z.boolean(),
  state: ProviderStateSchema,
  /** The fnox store's place (NodeWarden folder); secretsStore says which store the instance uses. */
  vaultFolder: z.string(),
  secretsStore: SecretsStoreSchema,
  secretNames: z.array(z.string()),
  configuredKeys: z.array(z.string()),
  missingKeys: z.array(z.string()),
  hint: z.string().nullable(),
  warning: z.string().nullable(),
  callbackUrl: z.string(),
  setupCommand: z.string().nullable(),
  openCommand: z.string().nullable(),
  steps: z.array(SetupStepSchema),
  /** Undoing setup: console steps (delete the OAuth client / Services ID and key), then the terminal. */
  removeSteps: z.array(SetupStepSchema),
});

export const McpInfoSchema = z.object({
  url: z.string(),
  metadataUrl: z.string(),
  authMode: z.literal("oauth2_admin"),
  tools: z.array(z.string()),
  /** The MCP connector client exists (whatever its state). */
  clientRegistered: z.boolean(),
  clientId: z.string(),
  clientState: z.enum(MCP_CLIENT_STATES),
  /** Redirect URIs the MCP client is registered with (Claude, Claude Code). */
  redirectUris: z.array(z.string()),
  /** How Claude Code connects with the stored client ID and secret. */
  claudeCodeCommand: z.string(),
});

export const SetupStatusSchema = z.object({
  issuer: z.string(),
  origins: z.array(z.string()),
  vaultFolder: z.string(),
  secretsStore: SecretsStoreSchema,
  emailOtpEnabled: z.boolean(),
  turnstileEnabled: z.boolean(),
  adminEmail: z.string().nullable(),
  readiness: z.array(ChecklistItemSchema),
  progress: z.object({
    requiredCompleted: z.number(),
    requiredTotal: z.number(),
    optionalCompleted: z.number(),
    optionalTotal: z.number(),
  }),
  nextAction: NextActionSchema.nullable(),
  mcp: McpInfoSchema,
  providers: z.array(ProviderSetupSchema),
  /**
   * The "add app" item (src/contract/apps.ts), staff view only: how many Remy apps are set up and
   * what is wrong with them on the Remy ID side. Each app is added and removed as a whole
   * (apps.add / apps.remove); null for anonymous callers.
   */
  apps: z
    .object({
      count: z.number(),
      problems: z.array(z.string()),
      page: z.string(),
      command: z.string(),
    })
    .nullable()
    .default(null),
});

export const SetupRemoveResultSchema = z.object({
  id: SetupItemIdSchema,
  /** removed: done by the Worker · absent: nothing to remove · terminal: run `command` · refused: not removable. */
  outcome: z.enum(["removed", "absent", "terminal", "refused"]),
  message: z.string(),
  command: z.string().nullable(),
  /**
   * For google and apple: what to undo in the provider's console (browser steps, for a person or an
   * agent signed in there), then the terminal step that runs `command`. Empty otherwise.
   */
  steps: z.array(SetupStepSchema),
});

export const SetupRestoreResultSchema = z.object({
  id: SetupItemIdSchema,
  /** restored: done by the Worker · already: nothing to do · terminal: run `command`. */
  outcome: z.enum(["restored", "already", "terminal"]),
  message: z.string(),
  command: z.string().nullable(),
});

/** Who is calling (`account.me`) — defined in src/contract/account.ts. */
export { MeResponseSchema, MeUserSchema } from "./account";
export type { MeResponse, MeUser } from "./account";

export const contract = {
  ...adminContract,
  apps: appsContract,
  account: accountContract,
  public: publicContract,
  setup: {
    status: oc
      .meta(
        anonymous({
          fullView: "setup:read",
          tool: {
            name: "setup_status",
            title: "Remy ID setup status",
            description:
              "Return live read-only setup readiness for Remy ID (required vs optional progress, Google/Apple provider state, public GCP project prefix, the Apple key's public thumbprint, whether Google and Apple accept the values (staff), and next recommended CLI command). Each readiness row says how to tear it down and set it up again: `removeVia` (server: call setup_remove · terminal: run `removeCommand`) and `restoreVia` (server: call setup_restore · terminal: run `command`). Never exposes secret values.",
          },
        }),
      )
      .input(z.object({}))
      .output(SetupStatusSchema),
    remove: oc
      .meta(
        requires("setup:remove", {
          name: "setup_remove",
          title: "Remove one Remy ID setup item",
          description:
            "Undo one setup item so it can be set up again from a clean slate (admins only, audited). The MCP connector client, the command line's sign-in client (`cli`) and the /docs/try page's public client (docs-try) are removed by the server itself; removing `cli` signs out everyone signed in with `bun run admin login`. Items stored as Worker secrets and in the secrets store (turnstile, google, apple, access) can only be removed from an admin's terminal: the result's `command` says what to run, or what to ask a person to run. For google and apple, `steps` also lists what to undo in the provider's console (delete the Google OAuth client; remove the Apple Services ID and revoke its key): an agent with a signed-in browser can do the browser steps, then the terminal command confirms with Google that the client is gone before removing the secrets. `email-otp` is turned off by the server (setup_restore turns it back on; the web admin is unreachable meanwhile unless Google/Apple sign-in works for an admin). `core-secrets` only returns its terminal command: running it takes the whole Worker down (everyone signed out, MCP included) until `bun run setup secrets -- --sync`. Check setup_status first; removing `mcp` signs out connected MCP clients, this one included.",
        }),
      )
      .meta(audits({ input: "id" }))
      .input(z.object({ id: SetupItemIdSchema }))
      .output(SetupRemoveResultSchema),
    restore: oc
      .meta(
        requires("setup:write", {
          name: "setup_restore",
          title: "Set one Remy ID setup item up again",
          description:
            "Undo setup_remove (admins only, audited). Items with restoreVia server are restored by the server itself: email-otp turns 6-digit email sign-in codes back on; cli registers the command line's sign-in client again; docs-try registers the public client the /docs/try page signs in with (no secret, not first party). Items set up from a terminal (core-secrets, turnstile, google, apple and access, which need secrets saved in the secrets store, and mcp, whose scopes `bun run setup mcp` chooses) return `outcome: terminal` and the `command` to run in an admin's terminal (or to ask a person to run). Safe to call again: email-otp answers `already` when codes are already on, cli when its client is registered, docs-try when its client is already as the page needs it.",
        }),
      )
      .meta(audits({ input: "id" }))
      .input(z.object({ id: SetupItemIdSchema }))
      .output(SetupRestoreResultSchema),
  },
};

export type Contract = typeof contract;
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;
export type SetupStep = z.infer<typeof SetupStepSchema>;
export type NextAction = z.infer<typeof NextActionSchema>;
export type ProviderSetup = z.infer<typeof ProviderSetupSchema>;
export type SetupStatus = z.infer<typeof SetupStatusSchema>;
export type SetupRemoveResult = z.infer<typeof SetupRemoveResultSchema>;
export type SetupRestoreResult = z.infer<typeof SetupRestoreResultSchema>;
