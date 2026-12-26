// `audit.health`'s answer (src/lib/health.ts): each check from src/lib/health-spec.ts with its value,
// threshold and whether it tripped. Computed, not a table, so plain zod.
import { z } from "zod";
import { HEALTH_CHECK_IDS } from "../lib/setup/health-spec";

export const HealthCheckSchema = z.object({
  id: z.enum(HEALTH_CHECK_IDS),
  label: z.string(),
  value: z.number(),
  unit: z.enum(["percent", "count"]),
  threshold: z.number(),
  tripped: z.boolean(),
  detail: z.string(),
});

export const HealthReportSchema = z.object({
  /** Milliseconds. */
  checkedAt: z.number(),
  windowMinutes: z.number(),
  tripped: z.number(),
  checks: z.array(HealthCheckSchema),
});

export type HealthReport = z.infer<typeof HealthReportSchema>;
