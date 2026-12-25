// Notices to apps (Security Event Tokens, src/lib/security-events.ts): one message per app and
// notice, sent by enqueueNotices when users.disable/enable/delete, account.delete, a merge or one of
// Apple's notices stores them. Each message is pushed and retried on its own clock with the
// notices' backoff (RETRY_DELAYS_MS, at most 6 hours apart, for DELIVERY_RETRY_HOURS), so an app
// that is down only delays its own notices. The D1 row records every attempt for staff
// (`audit notices`); the last one marks it failed and audits it, since Void-managed queues have no
// dead-letter queue. The 5-minute cron re-sends a message a row lost (sweepNotices).
//
// Health alerts the alert webhook didn't take the first time (src/lib/alert-webhook.ts) ride here
// too, told apart by their `alert` field: the same kind of work (a push to someone else's HTTP
// endpoint), retried after 1, 5 and 15 minutes and an hour; an alert given up on is audited.
//
// Deployed to Cloudflare as `remy-id-notices` (Void's guide/queues.md "Cloudflare queue names").
// Local dev: `vp dev` runs this consumer; or POST /__void/queue with the x-void-dev-trigger header.
import { defineQueue } from "void";
import { logger } from "void/log";
import { deliverOutbound } from "../lib/notices-batch";
import type { OutboundMessage } from "../lib/notices-batch";

/** Ten pushes at once per batch, each with a 10-second limit (DELIVERY_TIMEOUT_MS). */
export const maxBatchSize = 10;
/** The first attempt goes out within about two seconds of the change. */
export const maxBatchTimeout = 2;
/**
 * At most 10 batches at once: 100 pushes in flight and about 300 D1 writes, a small share of the one
 * D1 writer even when every app is down. Cloudflare's default would scale to 250.
 */
export const maxConcurrency = 10;
/**
 * Above the 10 attempts the backoff makes in 24 hours (1m, 5m, 15m, 1h, 3h, then every 6h). The
 * consumer gives up first, on the row's clock; Cloudflare's count only stops a message whose
 * handling keeps crashing, and the cron re-sends that one.
 */
export const maxRetries = 15;
/** A batch that throws is retried after the 2-minute claim lease (DELIVERY_LEASE_MS) has expired. */
export const retryDelay = 150;

export default defineQueue<OutboundMessage>(async (batch) => {
  const { notices, alerts } = await deliverOutbound(batch);
  if (notices.attempted > 0) {
    logger.info("remy-id: notices", { ...notices });
  }
  if (alerts.sent + alerts.retrying + alerts.failed + alerts.dropped > 0) {
    logger.info("remy-id: alert webhook retries", { ...alerts });
  }
});
