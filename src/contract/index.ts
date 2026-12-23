// Single source of truth for remy-id's admin/setup API (oRPC contract + MCP tool metadata).
// Shared by the Admin Setup Guide UI (/admin/setup), MCP server (/api/mcp), smoke checks, and CLI tools.
// Secret *values* never cross this contract — only booleans, key names, public hints, URLs, and specs.
import { oc } from "@orpc/contract";
import { mcp } from "@orpc/mcp";
import { z } from "zod";

export const ProviderIdSchema = z.enum(["google", "apple"]);
export const ProviderStateSchema = z.enum(["enabled", "partial", "not_configured", "planned"]);
export const ReadinessTierSchema = z.enum(["required", "optional"]);

export const CopyFieldSchema = z.object({
  label: z.string(),
  value: z.string(),
});

export const ChecklistItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  tier: ReadinessTierSchema,
  done: z.boolean(),
  detail: z.string(),
  command: z.string().nullable(),
});

export const NextActionSchema = z.object({
  title: z.string(),
  reason: z.string(),
  command: z.string(),
});

export const SetupStepSchema = z.object({
  id: z.string(),
  number: z.string(),
  title: z.string(),
  description: z.string(),
  actionLabel: z.string().nullable(),
  actionUrl: z.string().nullable(),
  fields: z.array(CopyFieldSchema),
});

export const ProviderSetupSchema = z.object({
  id: ProviderIdSchema,
  name: z.string(),
  required: z.boolean(),
  state: ProviderStateSchema,
  vaultFolder: z.string(),
  secretNames: z.array(z.string()),
  configuredKeys: z.array(z.string()),
  missingKeys: z.array(z.string()),
  hint: z.string().nullable(),
  warning: z.string().nullable(),
  callbackUrl: z.string(),
  setupCommand: z.string().nullable(),
  openCommand: z.string().nullable(),
  steps: z.array(SetupStepSchema),
});

export const McpInfoSchema = z.object({
  url: z.string(),
  metadataUrl: z.string(),
  authMode: z.literal("oauth2_admin"),
  tools: z.array(z.string()),
  clientRegistered: z.boolean(),
});

export const SetupStatusSchema = z.object({
  issuer: z.string(),
  origins: z.array(z.string()),
  vaultFolder: z.string(),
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
});

export const MeUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable(),
  emailVerified: z.boolean(),
});

export const MeResponseSchema = z.object({
  signedIn: z.boolean(),
  isAdmin: z.boolean(),
  user: MeUserSchema.nullable(),
});

export const contract = {
  setup: {
    status: oc
      .meta(
        mcp.tool({
          name: "setup_status",
          title: "Remy ID setup status",
          description:
            "Return live read-only setup readiness for Remy ID (required vs optional progress, Google/Apple provider state, public GCP project prefix, Apple JWT expiry, and next recommended CLI command). Never exposes secret values.",
          annotations: {
            readOnlyHint: true,
            idempotentHint: true,
            openWorldHint: false,
          },
        }),
      )
      .input(z.object({}))
      .output(SetupStatusSchema),
  },
};

export type Contract = typeof contract;
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;
export type NextAction = z.infer<typeof NextActionSchema>;
export type ProviderSetup = z.infer<typeof ProviderSetupSchema>;
export type SetupStatus = z.infer<typeof SetupStatusSchema>;
export type MeUser = z.infer<typeof MeUserSchema>;
export type MeResponse = z.infer<typeof MeResponseSchema>;
