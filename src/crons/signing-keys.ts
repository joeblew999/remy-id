// Every hour: rotate the JWKS signing keys (src/lib/keys.ts rotateSigningKeys, planned by
// src/lib/key-schedule.ts). It publishes the next key KEY_PREPUBLISH_HOURS before it signs, retires
// the key it replaces (still in JWKS for JWKS_GRACE_DAYS), deletes keys out of JWKS, and mints a
// key at once if none signs, so Better Auth never mints one lazily mid-request. The switch to the
// next key needs no run: it starts signing at its `createdAt` in every isolate at once.
// Idempotent (a run that arrives twice changes nothing the second time; two racing runs that both
// mint are tidied by the next one). Void starts every `db` operation of a job on the D1 primary.
// Local dev: POST /__void/scheduled with {"cron":"41 * * * *"} and the x-void-dev-trigger header.
import { defineScheduled } from "void";
import { logJob } from "../lib/shared/log";
import { rotateSigningKeys } from "../lib/auth/keys";

/** Minute 41 of every hour, away from the other schedules (cleanup 03:17, notices every 5 minutes). */
export const cron = "41 * * * *";

/**
 * One `cron.signing_keys` line per run (src/lib/log.ts): key ids are public (they are in JWKS); the
 * audit log has each change.
 */
export default defineScheduled((controller) =>
  logJob("signing_keys", async () => {
    const run = await rotateSigningKeys(controller.scheduledTime);
    return {
      minted: run.minted,
      rescheduled: run.rescheduled,
      retired: run.retired.length,
      pruned: run.pruned.length,
    };
  }),
);
