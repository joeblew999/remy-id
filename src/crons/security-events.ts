// Every 5 minutes: the safety net under the `notices` and `provider-revocations` queues
// (src/queues/*.ts), which do the sending and the retries. A pending notice or a kept Apple revoke
// that is SWEEP_GRACE_MS past due has lost its queue message, so it is made due again and gets a new
// one; then old finished notices are dropped. Without a queue (createTestEnv) this sends every due
// row itself, with the same backoff and the same 24 hours, as it did before the queues.
// Void starts every `db` operation of a job on the D1 primary, so claims and reads here are never
// stale. `env` carries BETTER_AUTH_SECRET and the Apple settings the revokes need.
// Local dev: POST /__void/scheduled with {"cron":"*/5 * * * *"} and the x-void-dev-trigger header.
import { defineScheduled } from "void";
import { logJob } from "../lib/shared/log";
import { sweepProviderRevocations } from "../lib/auth/provider-revocations";
import { pruneSecurityEvents, sweepNotices } from "../lib/auth/security-events";

export const cron = "*/5 * * * *";

/** One `cron.security_events` line per run (src/lib/log.ts): what each sweep did. */
export default defineScheduled((_controller, env) =>
  logJob("security_events", async () => {
    const notices = await sweepNotices();
    const pruned = await pruneSecurityEvents();
    const revokes = await sweepProviderRevocations(env);
    return {
      noticesRequeued: notices.requeued,
      noticesSent: notices.direct?.delivered ?? 0,
      noticesRetrying: notices.direct?.retrying ?? 0,
      noticesFailed: notices.direct?.failed ?? 0,
      noticesPruned: pruned,
      revokesRequeued: revokes.requeued,
      revokesDone: revokes.direct?.revoked ?? 0,
      revokesRetrying: revokes.direct?.retrying ?? 0,
      revokesFailed: revokes.direct?.failed ?? 0,
    };
  }),
);
