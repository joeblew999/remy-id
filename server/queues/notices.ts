// Notices to apps (Security Event Tokens, src/lib/security-events.ts): one message per app and
// notice, sent by enqueueNotices when users.disable/enable/delete, account.delete, a merge or one of
// Apple's notices stores them. Each message is pushed and retried on its own clock with the
// notices' backoff (RETRY_DELAYS_MS, at most 6 hours apart, for DELIVERY_RETRY_HOURS), so an app
// that is down only delays its own notices.
import { defineQueue } from "void";
import { logger } from "void/log";
import { deliverNoticeMessages } from "../lib/auth/security-events";
import type { NoticeMessage } from "../lib/auth/security-events";

export const maxBatchSize = 10;
export const maxBatchTimeout = 2;
export const maxConcurrency = 10;
export const maxRetries = 15;
export const retryDelay = 150;

export default defineQueue<NoticeMessage>(async (batch) => {
  const notices = await deliverNoticeMessages(batch);
  if (notices.attempted > 0) {
    logger.info("remy-id: notices", { ...notices });
  }
});
