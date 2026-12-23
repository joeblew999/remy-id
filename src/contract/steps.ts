// Guide steps as the contract carries them (setup.status provider guides, setup.remove, apps.*):
// numbered, with who does each (a person or agent in a signed-in browser, or an admin's terminal).
// Built from src/lib/setup-providers.ts GuideStep through toNumberedSteps.
import { z } from "zod";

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
  /** Who does this step: a person (or agent) in a signed-in browser, or an admin's terminal. */
  actor: z.enum(["browser", "terminal"]),
});

export type SetupStep = z.infer<typeof SetupStepSchema>;
