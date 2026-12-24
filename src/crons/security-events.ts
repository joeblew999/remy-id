// Every 5 minutes: retry notices to apps that did not accept them yet (backoff in
// src/lib/security-events.ts, given up after DELIVERY_RETRY_HOURS), then drop old finished ones;
// and retry the Apple revokes a deletion could not finish (src/lib/provider-revocations.ts, same
// backoff, same 24 hours).
// The first attempt happens right away in waitUntil when users.disable/enable/delete or
// account.delete queues the notice (and inline for the revoke); this only picks up what failed.
// Void starts every `db` operation of a job on the D1 primary, so claims and reads here are never
// stale. `env` carries BETTER_AUTH_SECRET and the Apple settings the revokes need.
// Local dev: POST /__void/scheduled with {"cron":"*/5 * * * *"} and the x-void-dev-trigger header.
import { defineScheduled } from "void";
import { logger } from "void/log";
import { retryProviderRevocations } from "../lib/provider-revocations";
import { deliverSecurityEvents, pruneSecurityEvents } from "../lib/security-events";

export const cron = "*/5 * * * *";

export default defineScheduled(async (_controller, env) => {
  const run = await deliverSecurityEvents();
  const pruned = await pruneSecurityEvents();
  if (run.attempted > 0 || pruned > 0) {
    logger.info("remy-id: security events", { ...run, pruned });
  }
  const revokes = await retryProviderRevocations(env);
  if (revokes.attempted > 0) {
    logger.info("remy-id: provider revokes", { ...revokes });
  }
});
