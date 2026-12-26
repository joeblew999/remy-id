// Apple revokes a deletion or a disconnect could not finish (src/lib/provider-revocations.ts): one
// message per kept token, sent when the row is stored with the first retry's delay, then retried on
// its own clock with the notices' backoff until DELIVERY_RETRY_HOURS. The row (token encrypted with
// BETTER_AUTH_SECRET) is deleted when Apple accepts or when Remy ID gives up; both are audited. The
// 5-minute cron re-sends a message a row lost (sweepProviderRevocations).
//
// Deployed to Cloudflare as `remy-id-provider-revocations`. `env` carries BETTER_AUTH_SECRET and the
// Apple settings the revokes need.
import { defineQueue } from "void";
import { logger } from "void/log";
import { retryRevocationMessages } from "../lib/auth/provider-revocations";
import type { RevocationMessage } from "../lib/auth/provider-revocations";

export const maxBatchSize = 10;
export const maxBatchTimeout = 5;
/** Two batches at once: these are rare, and Apple is one endpoint. */
export const maxConcurrency = 2;
/** Above the 10 attempts the backoff makes in 24 hours; the consumer gives up first. */
export const maxRetries = 15;
/** A batch that throws is retried after the 2-minute claim lease has expired. */
export const retryDelay = 150;

export default defineQueue<RevocationMessage>(async (batch, env) => {
  const run = await retryRevocationMessages(batch, env);
  if (run.attempted > 0) {
    logger.info("remy-id: provider revokes", { ...run });
  }
});
