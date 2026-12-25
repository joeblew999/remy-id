// What `/health?deep=1` answers (src/routes/health.ts, read by src/lib/deep-health.ts): one row
// per part the Worker needs, each with a status and how long it took. No database code here, so
// smoke (cli/check-live.ts) and the tests read the same shape.
//
// The answer carries no secret and no internal id: no D1 or KV id, no key id, no address.
import { z } from "zod";

/** The parts, in the order they are checked and shown. */
export const DEEP_CHECK_IDS = [
  "database",
  "kv",
  "email",
  "queues",
  "signing-keys",
  "release",
] as const;
export type DeepCheckId = (typeof DEEP_CHECK_IDS)[number];

/** ok: working; warn: works, but worth a look; fail: broken (the answer is 503). */
export const DEEP_STATUSES = ["ok", "warn", "fail"] as const;
export type DeepStatus = (typeof DEEP_STATUSES)[number];

export const DeepCheckSchema = z.object({
  id: z.enum(DEEP_CHECK_IDS),
  status: z.enum(DEEP_STATUSES),
  /** How long the check took, in milliseconds. */
  ms: z.number().int().nonnegative(),
  detail: z.string(),
});
export type DeepCheck = z.infer<typeof DeepCheckSchema>;

export const DeepHealthSchema = z.object({
  /** False when any check failed (then the HTTP status is 503). */
  ok: z.boolean(),
  service: z.literal("remy-id"),
  version: z.string(),
  commit: z.string().nullable(),
  /** When the checks ran (ISO 8601). */
  checkedAt: z.string(),
  checks: z.array(DeepCheckSchema),
});
export type DeepHealth = z.infer<typeof DeepHealthSchema>;

/** The query that asks for the deep checks. */
export const DEEP_HEALTH_PATH = "/health?deep=1";

/** A check that hasn't answered within this long fails (the others still answer). */
export const DEEP_CHECK_TIMEOUT_MS = 5000;

/** Whether the answer's checks are all there, once each, in order. */
export function deepChecksComplete(checks: ReadonlyArray<Pick<DeepCheck, "id">>): boolean {
  return (
    checks.length === DEEP_CHECK_IDS.length && checks.every((c, i) => c.id === DEEP_CHECK_IDS[i])
  );
}
