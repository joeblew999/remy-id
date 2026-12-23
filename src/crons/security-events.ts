// Every 5 minutes: retry notices to apps that did not accept them yet (backoff in
// src/lib/security-events.ts, given up after DELIVERY_RETRY_HOURS), then drop old finished ones;
// and retry the Apple revokes a deletion could not finish (src/lib/provider-revocations.ts, same
// backoff, same 24 hours).
// The first attempt happens right away in waitUntil when users.disable/enable/delete or
// account.delete queues the notice (and inline for the revoke); this only picks up what failed.
// Local dev: POST /__void/scheduled with {"cron":"*/5 * * * *"} and the x-void-dev-trigger header.
import { defineScheduled } from "void";
import { retryProviderRevocations } from "../lib/provider-revocations";
import { remyIdEnv } from "../lib/rest-admin";
import { deliverSecurityEvents, pruneSecurityEvents } from "../lib/security-events";

export const cron = "*/5 * * * *";

export default defineScheduled(async (_controller, env) => {
  const db = remyIdEnv(env).DB;
  if (!db) {
    return;
  }
  const run = await deliverSecurityEvents(db);
  const pruned = await pruneSecurityEvents(db);
  if (run.attempted > 0 || pruned > 0) {
    // oxlint-disable-next-line no-console
    console.log("remy-id: security events", JSON.stringify({ ...run, pruned }));
  }
  const revokes = await retryProviderRevocations(db, env);
  if (revokes.attempted > 0) {
    // oxlint-disable-next-line no-console
    console.log("remy-id: provider revokes", JSON.stringify(revokes));
  }
});
