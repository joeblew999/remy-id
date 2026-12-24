// Retries of sign-in code emails that Cloudflare didn't take the first time (src/lib/sign-in-code-email.ts):
// a rate limit, a 5xx or a timeout. One message per code, encrypted with BETTER_AUTH_SECRET, sent
// again after 10 s, 30 s, 1 min, 2 min and 4 min while it is still the person's current code.
// The request already told the person sending is slow and audited the first failure; this audits
// the final outcome. A message whose handling keeps throwing stops at maxRetries: by then the code
// has expired anyway, and the person asks for a new one.
//
// Deployed to Cloudflare as `remy-id-sign-in-codes`.
import { defineQueue } from "void";
import { logger } from "void/log";
import { retrySignInCodes } from "../lib/sign-in-code-email";
import type { SignInCodeMessage } from "../lib/sign-in-code-email";

export const maxBatchSize = 10;
/** A retry is already late: deliver as soon as its delay is over. */
export const maxBatchTimeout = 1;
/** During an email outage every code can land here: enough batches to keep up with peak sign-ins. */
export const maxConcurrency = 20;
/** One more than CODE_RETRY_DELAYS_S has steps; the consumer stops on the code's clock first. */
export const maxRetries = 6;
export const retryDelay = 10;

export default defineQueue<SignInCodeMessage>(async (batch, env) => {
  const run = await retrySignInCodes(batch, env);
  if (run.sent + run.failed + run.retrying > 0) {
    logger.info("remy-id: sign-in code retries", { ...run });
  }
});
