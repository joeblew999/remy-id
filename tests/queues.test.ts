// The `notices` and `provider-revocations` Void queues (server/queues/*.ts): one message per notice or
// kept Apple revoke, each retried on its own clock, the D1 row as the record staff see and the
// dead-letter record, and the 5-minute cron as the net for lost messages. Runs the real consumers
// and sweepers on Void's local D1 with a FakeQueue under the producer's binding (tests/_fake-queue.ts);
// the path without a queue is what tests/identity-lifecycle.test.ts and tests/token-exchange.test.ts
// already cover.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { sendNotices } from "../server/lib/account/identity-lifecycle";
import type { LifecycleDeps } from "../server/lib/account/identity-lifecycle";
import {
  queueProviderRevocation,
  retryRevocationMessages,
  sweepProviderRevocations,
} from "../server/lib/auth/provider-revocations";
import type { RevocationMessage } from "../server/lib/auth/provider-revocations";
import {
  CLAIM_TOLERANCE_MS,
  DELIVERY_FAILED_ACTION,
  DELIVERY_RETRY_WINDOW_MS,
  RETRY_DELAYS_MS,
  SWEEP_GRACE_MS,
  deliverNoticeMessages,
  queueNotices,
  setClientEventsUri,
  sweepNotices,
} from "../server/lib/auth/security-events";
import type { FetchLike, NoticeMessage, PreparedNotices } from "../server/lib/auth/security-events";
import { exec, row, rows, setupTestEnv } from "./_env";
import { FakeQueue, batchOf, bindQueue } from "./_fake-queue";
import type { Decision } from "./_fake-queue";
import { makeDeveloperKey } from "./_fake-apple";

const META = { ip: null, country: null, userAgent: null };
const UP = "https://up.example/events";
const DOWN = "https://down.example/events";
const BUNDLE_ID = "net.ubuntusoftware.remy-sport";

const fx = setupTestEnv();
const notices = new FakeQueue<NoticeMessage>();
const revokes = new FakeQueue<RevocationMessage>();
let unbind: Array<() => void> = [];

beforeEach(() => {
  notices.take();
  revokes.take();
  notices.refuse = false;
  revokes.refuse = false;
  unbind = [
    bindQueue(fx, "QUEUE_NOTICES", notices),
    bindQueue(fx, "QUEUE_PROVIDER_REVOCATIONS", revokes),
  ];
});

afterEach(() => {
  unbind.forEach((undo) => undo());
});

/** Apps' events URLs: `up.example` answers 202, `down.example` is down. Records every push. */
function apps() {
  const pushed: Array<string> = [];
  const fetch: FetchLike = async (url) => {
    pushed.push(url);
    if (url === DOWN) {
      throw new TypeError("fetch failed");
    }
    return new Response(null, { status: 202 });
  };
  return { pushed, fetch };
}

/** One notice about `subject` for each app, stored as queueNotices stores them; returns the ids. */
async function storeNotices(
  clientIds: ReadonlyArray<string>,
  now: number,
  subject = "user-1",
): Promise<Array<string>> {
  for (const clientId of clientIds) {
    await setClientEventsUri(clientId, clientId === "down-app" ? DOWN : UP);
  }
  return queueNotices(prepared(clientIds, subject), now);
}

function prepared(clientIds: ReadonlyArray<string>, subject: string): PreparedNotices {
  return {
    event: "account-disabled",
    notices: clientIds.map((clientId) => ({
      clientId,
      name: clientId,
      id: crypto.randomUUID(),
      event: "account-disabled",
      subject,
      email: "person@remy-id.test",
      token: `set-for-${clientId}`,
    })),
    noEventsUri: [],
  };
}

function notice(id: string) {
  return row<{ status: string; attempts: number; nextAttemptAt: number; lastError: string | null }>(
    fx.db,
    "SELECT status, attempts, nextAttemptAt, lastError FROM security_event_delivery WHERE id = ?",
    id,
  );
}

/** Decisions in message order (the consumer settles messages concurrently). */
function byMessage(decisions: Array<Decision>): Array<Decision> {
  return [...decisions].sort((a, b) => a.index - b.index);
}

function auditOf(action: string) {
  return rows<{ target: string; detail: string }>(
    fx.db,
    "SELECT target, detail FROM audit_log WHERE action = ? ORDER BY rowid",
    action,
  );
}

describe("the notices queue", () => {
  it("sendNotices gives each app's notice its own message and sends nothing itself", async () => {
    const deferred: Array<Promise<unknown>> = [];
    const deps: LifecycleDeps = {
      env: fx.env,
      signer: () => Promise.reject(new Error("not signing here")),
      defer: (work) => deferred.push(work),
      meta: META,
    };
    const notes = prepared(["sport", "docs"], "user-1");
    await sendNotices(deps, notes);

    expect(notices.take()).toEqual(
      notes.notices.map((n) => ({ body: { id: n.id }, delaySeconds: undefined })),
    );
    expect(deferred).toHaveLength(0);
  });

  it("a queue that refuses: sendNotices sends right away instead, so nothing waits", async () => {
    const { pushed, fetch } = apps();
    await setClientEventsUri("sport", UP);
    const deferred: Array<Promise<unknown>> = [];
    notices.refuse = true;
    await sendNotices(
      {
        env: fx.env,
        signer: () => Promise.reject(new Error("not signing here")),
        defer: (work) => deferred.push(work),
        fetch,
        meta: META,
      },
      prepared(["sport"], "user-1"),
    );
    expect(deferred).toHaveLength(1);
    await Promise.all(deferred);
    expect(pushed).toEqual([UP]);
  });

  it("an app that is down retries only its own message, with the backoff; the others are delivered", async () => {
    const { pushed, fetch } = apps();
    const now = 1_000_000_000;
    const [up, down, alsoUp] = await storeNotices(["up-app", "down-app", "other-app"], now);
    const { batch, decisions } = batchOf(
      "remy-id-notices",
      [up, down, alsoUp].map((id) => ({ id })),
    );

    const run = await deliverNoticeMessages(batch, { now, fetch });

    expect(run).toEqual({ attempted: 3, delivered: 2, retrying: 1, failed: 0 });
    expect([...pushed].sort()).toEqual([DOWN, UP, UP]);
    expect(byMessage(decisions)).toEqual([
      { index: 0, ack: true },
      { index: 1, retry: RETRY_DELAYS_MS[0] / 1000 },
      { index: 2, ack: true },
    ]);
    expect(await notice(up)).toMatchObject({ status: "delivered", attempts: 1 });
    expect(await notice(down)).toMatchObject({
      status: "pending",
      attempts: 1,
      nextAttemptAt: now + RETRY_DELAYS_MS[0],
      lastError: "TypeError: fetch failed",
    });

    // The retried message comes back when its notice is due (a little early still counts).
    const again = batchOf("remy-id-notices", [{ id: down }], 2);
    const later = now + RETRY_DELAYS_MS[0] - CLAIM_TOLERANCE_MS;
    expect(await deliverNoticeMessages(again.batch, { now: later, fetch })).toMatchObject({
      attempted: 1,
      retrying: 1,
    });
    expect(again.decisions).toEqual([{ index: 0, retry: RETRY_DELAYS_MS[1] / 1000 }]);
    expect(await notice(down)).toMatchObject({ attempts: 2 });
  });

  it("a message with nothing to send is acknowledged unsent: delivered, not due (a duplicate), or gone", async () => {
    const { pushed, fetch } = apps();
    const now = 1_000_000_000;
    const [delivered, waiting] = await storeNotices(["up-app", "down-app"], now);
    await exec(
      fx.db,
      "UPDATE security_event_delivery SET status = 'delivered' WHERE id = ?",
      delivered,
    );
    await exec(
      fx.db,
      "UPDATE security_event_delivery SET nextAttemptAt = ? WHERE id = ?",
      now + CLAIM_TOLERANCE_MS + 1,
      waiting,
    );
    const { batch, decisions } = batchOf("remy-id-notices", [
      { id: delivered },
      { id: waiting },
      { id: "no-such-notice" },
    ]);

    expect(await deliverNoticeMessages(batch, { now, fetch })).toMatchObject({ attempted: 0 });
    expect(pushed).toEqual([]);
    expect(byMessage(decisions)).toEqual([
      { index: 0, ack: true },
      { index: 1, ack: true },
      { index: 2, ack: true },
    ]);
  });

  it("the last attempt marks the notice failed and audits it: the row is the dead-letter record", async () => {
    const { fetch } = apps();
    const now = 1_000_000_000;
    const [down] = await storeNotices(["down-app"], now);
    const { batch, decisions } = batchOf("remy-id-notices", [{ id: down }], 10);

    const run = await deliverNoticeMessages(batch, { now: now + DELIVERY_RETRY_WINDOW_MS, fetch });

    expect(run).toMatchObject({ attempted: 1, failed: 1 });
    expect(decisions).toEqual([{ index: 0, ack: true }]);
    expect(await notice(down)).toMatchObject({ status: "failed" });
    const [audited] = await auditOf(DELIVERY_FAILED_ACTION);
    expect(audited.target).toBe("down-app");
    expect(audited.detail).toContain("Gave up telling down-app");
  });

  it("the cron re-sends a notice whose message was lost, and only that one", async () => {
    const now = 1_000_000_000;
    const [lost, onTime] = await storeNotices(["up-app", "other-app"], now - SWEEP_GRACE_MS - 1);
    await exec(
      fx.db,
      "UPDATE security_event_delivery SET nextAttemptAt = ? WHERE id = ?",
      now - 60_000,
      onTime,
    );

    expect(await sweepNotices({ now })).toEqual({ requeued: 1, direct: null });
    expect(notices.take()).toEqual([{ body: { id: lost }, delaySeconds: undefined }]);
    // Due now for the new message, and not lost again for SWEEP_GRACE_MS.
    expect(await notice(lost)).toMatchObject({ status: "pending", nextAttemptAt: now });
    expect(await sweepNotices({ now: now + 1 })).toEqual({ requeued: 0, direct: null });
  });

  it("the cron sends directly when the queue refuses, or when there is no queue", async () => {
    const { pushed, fetch } = apps();
    const now = 1_000_000_000;
    await storeNotices(["up-app"], now - SWEEP_GRACE_MS - 1);
    notices.refuse = true;
    expect(await sweepNotices({ now, fetch })).toMatchObject({
      requeued: 0,
      direct: { attempted: 1, delivered: 1 },
    });
    expect(pushed).toEqual([UP]);

    unbind.forEach((undo) => undo());
    unbind = [];
    await storeNotices(["other-app"], now, "user-2");
    expect(await sweepNotices({ now, fetch })).toMatchObject({
      requeued: 0,
      direct: { attempted: 1, delivered: 1 },
    });
  });
});

function revocation(id: string) {
  return row<{ attempts: number; nextAttemptAt: number; lastError: string }>(
    fx.db,
    "SELECT attempts, nextAttemptAt, lastError FROM provider_revocation WHERE id = ?",
    id,
  );
}

/** Apple's revoke endpoint: records each call, answers 200 unless `down`. */
async function apple(down = false) {
  const key = await makeDeveloperKey();
  const calls: Array<string> = [];
  return {
    calls,
    appleSettings: {
      servicesId: "net.ubuntusoftware.remy-id",
      teamId: "TEAM123456",
      keyId: key.keyId,
      privateKeyPem: key.privateKeyPem,
    },
    fetch: async (url: string) => {
      calls.push(url);
      return down
        ? new Response(JSON.stringify({ error: "server_error" }), { status: 503 })
        : new Response(null, { status: 200 });
    },
  };
}

describe("the provider-revocations queue", () => {
  const input = {
    provider: "apple",
    clientId: BUNDLE_ID,
    token: "apple-refresh-token",
    tokenTypeHint: "refresh_token",
    userId: "user-1",
    email: "person@remy-id.test",
    error: "fetch failed",
  } as const;

  async function queued(now: number): Promise<string> {
    await queueProviderRevocation(fx.env, input, now);
    const [sent] = revokes.take();
    return sent.body.id;
  }

  it("a kept token gets its message with the first retry's delay; the token stays in D1, encrypted", async () => {
    const now = 1_000_000_000;
    await queueProviderRevocation(fx.env, input, now);
    const [sent] = revokes.take();
    expect(sent.delaySeconds).toBe(RETRY_DELAYS_MS[0] / 1000);
    expect(JSON.stringify(sent.body)).not.toContain(input.token);
    const stored = await row<{ token: string }>(
      fx.db,
      "SELECT token FROM provider_revocation WHERE id = ?",
      sent.body.id,
    );
    expect(stored?.token).not.toContain(input.token);
  });

  it("Apple still down: the message is retried after the next step; Apple back: revoked and audited", async () => {
    const now = 1_000_000_000;
    const id = await queued(now);
    const due = now + RETRY_DELAYS_MS[0];

    const down = await apple(true);
    const first = batchOf("remy-id-provider-revocations", [{ id }]);
    expect(await retryRevocationMessages(first.batch, fx.env, { ...down, now: due })).toMatchObject(
      {
        attempted: 1,
        retrying: 1,
      },
    );
    expect(first.decisions).toEqual([{ index: 0, retry: RETRY_DELAYS_MS[1] / 1000 }]);
    expect(await revocation(id)).toMatchObject({
      attempts: 2,
      nextAttemptAt: due + RETRY_DELAYS_MS[1],
    });

    const up = await apple();
    const second = batchOf("remy-id-provider-revocations", [{ id }], 2);
    const next = due + RETRY_DELAYS_MS[1];
    expect(await retryRevocationMessages(second.batch, fx.env, { ...up, now: next })).toMatchObject(
      {
        attempted: 1,
        revoked: 1,
      },
    );
    expect(second.decisions).toEqual([{ index: 0, ack: true }]);
    expect(up.calls).toHaveLength(1);
    expect(await revocation(id)).toBeNull();
    expect(await auditOf("provider.revoked")).toEqual([
      expect.objectContaining({ target: BUNDLE_ID }),
    ]);
  });

  it("a message for a row that is gone or not due is acknowledged without calling Apple", async () => {
    const now = 1_000_000_000;
    const id = await queued(now);
    const up = await apple();
    const { batch, decisions } = batchOf("remy-id-provider-revocations", [{ id }, { id: "gone" }]);
    expect(await retryRevocationMessages(batch, fx.env, { ...up, now })).toMatchObject({
      attempted: 0,
    });
    expect(decisions).toEqual([
      { index: 0, ack: true },
      { index: 1, ack: true },
    ]);
    expect(up.calls).toEqual([]);
  });

  it("gives up after 24 hours: the row goes, the failure is audited, the message is acknowledged", async () => {
    const now = 1_000_000_000;
    const id = await queued(now);
    const { batch, decisions } = batchOf("remy-id-provider-revocations", [{ id }], 10);
    const run = await retryRevocationMessages(batch, fx.env, {
      appleSettings: null,
      now: now + DELIVERY_RETRY_WINDOW_MS,
    });
    expect(run).toMatchObject({ attempted: 1, failed: 1 });
    expect(decisions).toEqual([{ index: 0, ack: true }]);
    expect(await revocation(id)).toBeNull();
    const [failed] = await auditOf("provider.revoke_failed");
    expect(failed.detail).toContain("Gave up asking Apple");
  });

  it("the cron re-sends a lost row's message, or retries it directly without a queue", async () => {
    const now = 1_000_000_000;
    const id = await queued(now - RETRY_DELAYS_MS[0] - SWEEP_GRACE_MS - 1);
    expect(await sweepProviderRevocations(fx.env, { now })).toEqual({ requeued: 1, direct: null });
    expect(revokes.take()).toEqual([{ body: { id }, delaySeconds: 0 }]);
    expect(await revocation(id)).toMatchObject({ nextAttemptAt: now });

    unbind.forEach((undo) => undo());
    unbind = [];
    const up = await apple();
    expect(await sweepProviderRevocations(fx.env, { ...up, now })).toMatchObject({
      requeued: 0,
      direct: { attempted: 1, revoked: 1 },
    });
    expect(await revocation(id)).toBeNull();
  });
});
