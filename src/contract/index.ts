// Single source of truth for remy-id's admin/setup API (oRPC contract).
// Shared by the Admin Setup Guide UI (/admin/setup), smoke checks, and CLI tools.
// Secret *values* never cross this contract — only booleans, URLs, folder names, and setup specs.
import { oc } from "@orpc/contract";
import { z } from "zod";

export const ProviderIdSchema = z.enum(["google", "apple"]);
export const ProviderStateSchema = z.enum(["enabled", "not_configured", "planned"]);

export const CopyFieldSchema = z.object({
  label: z.string(),
  value: z.string(),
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
  state: ProviderStateSchema,
  vaultFolder: z.string(),
  secretNames: z.array(z.string()),
  callbackUrl: z.string(),
  setupCommand: z.string().nullable(),
  openCommand: z.string().nullable(),
  steps: z.array(SetupStepSchema),
});

export const SetupStatusSchema = z.object({
  issuer: z.string(),
  origins: z.array(z.string()),
  vaultFolder: z.string(),
  emailOtpEnabled: z.boolean(),
  turnstileEnabled: z.boolean(),
  adminEmail: z.string().nullable(),
  providers: z.array(ProviderSetupSchema),
});

export const contract = {
  setup: {
    status: oc.input(z.object({})).output(SetupStatusSchema),
  },
};

export type Contract = typeof contract;
export type ProviderSetup = z.infer<typeof ProviderSetupSchema>;
export type SetupStatus = z.infer<typeof SetupStatusSchema>;
