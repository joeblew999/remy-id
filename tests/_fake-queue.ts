// Void queues in tests: Void's createTestEnv() has no queue producers (guide/testing.md), so a test
// puts a FakeQueue under the producer's binding name (QUEUE_<NAME>, what `queues[name]` reads) and
// hands its consumer a batch made by batchOf, which records each message's ack or retry.
import type { QueueBatch, QueueMessage, QueueRetryOptions } from "void";
import type { Fixture } from "./_env";

export interface Sent<T> {
  body: T;
  delaySeconds: number | undefined;
}

/** A queue producer (Cloudflare's `Queue`): keeps what was sent; `refuse` makes sends throw. */
export class FakeQueue<T> {
  readonly sent: Array<Sent<T>> = [];
  refuse = false;

  async send(body: T, options?: { delaySeconds?: number }): Promise<void> {
    if (this.refuse) {
      throw new Error("Queue send failed: test queue refuses");
    }
    this.sent.push({ body, delaySeconds: options?.delaySeconds });
  }

  async sendBatch(messages: Iterable<{ body: T; delaySeconds?: number }>): Promise<void> {
    if (this.refuse) {
      throw new Error("Queue sendBatch failed: test queue refuses");
    }
    for (const message of messages) {
      this.sent.push({ body: message.body, delaySeconds: message.delaySeconds });
    }
  }

  /** What was sent since the last take. */
  take(): Array<Sent<T>> {
    return this.sent.splice(0);
  }
}

/** Puts `queue` under `binding` in the test env (every request scope sees it) until the returned undo. */
export function bindQueue(fx: Fixture, binding: string, queue: object): () => void {
  const env = fx.t.env;
  Reflect.set(env, binding, queue);
  return () => {
    Reflect.deleteProperty(env, binding);
  };
}

export type Decision = { index: number; ack: true } | { index: number; retry: number | undefined };

/** A batch as Cloudflare delivers it; `decisions` records each message's ack or retry, in order. */
export function batchOf<T>(
  queue: string,
  bodies: ReadonlyArray<T>,
  attempts = 1,
): { batch: QueueBatch<T>; decisions: Array<Decision> } {
  const decisions: Array<Decision> = [];
  const messages: Array<QueueMessage<T>> = bodies.map((body, index) => ({
    id: `message-${index}`,
    timestamp: new Date(),
    body,
    attempts,
    ack() {
      decisions.push({ index, ack: true });
    },
    retry(options?: QueueRetryOptions) {
      decisions.push({ index, retry: options?.delaySeconds });
    },
  }));
  return {
    batch: {
      queue,
      messages,
      ackAll() {
        messages.forEach((message) => message.ack());
      },
      retryAll(options?: QueueRetryOptions) {
        messages.forEach((message) => message.retry(options));
      },
    },
    decisions,
  };
}
