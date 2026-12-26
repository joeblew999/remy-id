// Retries of the emails a person gets that Cloudflare didn't take the first time: a rate limit, a 5xx
// or a timeout.
//   - Sign-in codes (src/lib/sign-in-code-email.ts): one message per code, encrypted with
//     BETTER_AUTH_SECRET, sent again after 10 s, 30 s, 1 min, 2 min and 4 min while it is still the
//     person's current code. The request already told the person sending is slow and audited the
//     first failure; this audits the final outcome. A message whose handling keeps throwing stops at
//     maxRetries: by then the code has expired anyway, and the person asks for a new one.
//   - Account notices (src/lib/account-notices.ts: address changed, sign-in method connected or
//     removed, account deleted), told apart by their `notice` field: sent again after 1, 5 and 15
//     minutes and an hour; a notice given up on is audited.
//
// Deployed to Cloudflare as `remy-id-sign-in-codes`.
import { defineQueue } from "void";
import type { QueueMessage } from "void";
import { logger } from "void/log";
import { isNoticeMessage, retryAccountNotices } from "../lib/account/account-notices";
import type { AccountNoticeMessage } from "../lib/account/account-notices";
import { retrySignInCodes } from "../lib/auth/sign-in-code-email";
import type { SignInCodeMessage } from "../lib/auth/sign-in-code-email";

export const maxBatchSize = 10;
/** A retry is already late: deliver as soon as its delay is over. */
export const maxBatchTimeout = 1;
/** During an email outage every code can land here: enough batches to keep up with peak sign-ins. */
export const maxConcurrency = 20;
/** One more than CODE_RETRY_DELAYS_S has steps; the consumer stops on the code's clock first. */
export const maxRetries = 6;
export const retryDelay = 10;

type PersonEmailMessage = SignInCodeMessage | AccountNoticeMessage;

function isNotice(
  message: QueueMessage<PersonEmailMessage>,
): message is QueueMessage<AccountNoticeMessage> {
  return isNoticeMessage(message.body);
}

function isCode(
  message: QueueMessage<PersonEmailMessage>,
): message is QueueMessage<SignInCodeMessage> {
  return !isNoticeMessage(message.body);
}

export default defineQueue<PersonEmailMessage>(async (batch, env) => {
  const codes = await retrySignInCodes({ ...batch, messages: batch.messages.filter(isCode) }, env);
  if (codes.sent + codes.failed + codes.retrying > 0) {
    logger.info("remy-id: sign-in code retries", { ...codes });
  }
  const notices = await retryAccountNotices(batch.messages.filter(isNotice));
  if (notices.sent + notices.failed + notices.retrying > 0) {
    logger.info("remy-id: account notice retries", { ...notices });
  }
});
