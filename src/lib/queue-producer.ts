// The producer side of Remy ID's Void queues (src/queues/*.ts, Void's guide/queues.md), or null when
// this runtime has none. A deployed Worker and `vp dev` always have them; `createTestEnv()` has only
// the ones a test passes in (`vars: { QUEUE_NOTICES: … }`). Callers fall back to their direct path
// (waitUntil, the cron) on null, so a missing or failing queue never loses work.
import { queues } from "void/queues";
import type { QueueMap } from "void/queues";

/** `queues[name]`, or null when the binding is missing (Void throws for a missing binding). */
export function queueProducer<K extends keyof QueueMap>(name: K): QueueMap[K] | null {
  try {
    return queues[name];
  } catch {
    return null;
  }
}

/** Cloudflare caps one sendBatch at 100 messages. */
export const SEND_BATCH_MAX = 100;

/** Cloudflare caps a message's delay (send or retry) at 12 hours. */
export const MAX_DELAY_SECONDS = 12 * 60 * 60;

/** Whole seconds from now until `at` (ms), within Cloudflare's 0…12 h. */
export function delaySecondsUntil(at: number, now: number): number {
  return Math.min(MAX_DELAY_SECONDS, Math.max(0, Math.ceil((at - now) / 1000)));
}
