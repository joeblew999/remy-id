// Provider revokes that failed when an identity was deleted, retried until the provider accepts
// them (plans/mobile-sign-in.md, "Account deletion and Apple revoke").
//
// Deleting an identity asks Apple to revoke every token Remy ID holds for the person (Apple
// requires it; src/lib/provider-revokers.ts), and disconnecting an Apple link from /account asks
// for that link's (account.methods.disconnect). An Apple outage must neither block either nor
// lose the revoke, so a token Apple did not revoke is queued here, encrypted with
// BETTER_AUTH_SECRET, BEFORE the purge deletes the `account` and `apple_grant` rows it came from.
// Each row gets its own message on the `provider-revocations` Void queue
// (src/queues/provider-revocations.ts), retried on its own clock with the notices' backoff
// (RETRY_DELAYS_MS) until DELIVERY_RETRY_HOURS. The 5-minute cron (src/crons/security-events.ts)
// re-sends a message a row lost, and without a queue (createTestEnv) sends due rows itself, as
// before the queue. The row is the dead-letter record. A row is deleted when Apple accepts
// the revoke (audited) or when Remy ID gives up (audited as a failure: the person can still
// remove Remy under Apple Account → Sign in with Apple, TN3194's fallback). Staff see the rows in
// `audit notices` (Web /admin/audit, CLI, MCP `audit_notices`); never the token.
//
// Not in security_event_delivery on purpose: that table's rows are listed beside the notices and
// sent to apps' events URLs; these hold a provider token and are sent to Apple with a client
// secret minted per client id.
//
// Queries run on Void's `db` (plans/typed-data.md): `providerRevocation` in @schema. A claim is one
// UPDATE … RETURNING, so it always runs on the primary.
import { providerRevocation } from "@schema";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import type { QueueBatch } from "void";
import { and, asc, db, eq, inArray, lte } from "void/db";
import { logger } from "void/log";
import { AUDIT_ACTIONS } from "../admin/admin-catalog";
import { appleClientSecret, readAppleSettings, revokeAppleToken } from "./apple";
import type { AppleFetch, AppleSettings, AppleTokenTypeHint } from "./apple";
import { logAudit } from "../admin/audit";
import { SEND_BATCH_MAX, delaySecondsUntil, queueProducer } from "../shared/queue-producer";
import {
  CLAIM_TOLERANCE_MS,
  DELIVERY_LEASE_MS,
  SWEEP_BATCH,
  SWEEP_GRACE_MS,
  nextAttemptAt,
} from "./security-events";
import { DELIVERY_RETRY_HOURS } from "./security-event-types";
import { readStringProp } from "../setup/setup-spec";

/** Audit actions written here ("failed": counted as a failure). */
export const PROVIDER_REVOCATION_ACTIONS = {
  revoked: AUDIT_ACTIONS.providerRevoked,
  failed: AUDIT_ACTIONS.providerRevokeFailed,
} as const;

/** Most rows one cron run sends without the queue. */
export const PROVIDER_REVOCATION_BATCH = 25;

/** Providers whose revokes can be queued (labels for audit details and staff views). */
export const PROVIDER_LABEL: Record<string, string> = { apple: "Apple" };

export interface QueuedRevocation {
  provider: "apple";
  clientId: string;
  token: string;
  tokenTypeHint: AppleTokenTypeHint;
  userId: string;
  email: string | null;
  error: string;
}

function clip(value: string, max = 200): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function authSecret(env: unknown): string {
  const secret = readStringProp(env, "BETTER_AUTH_SECRET");
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not set, so the token can't be kept for a retry.");
  }
  return secret;
}

/**
 * Keeps a token the provider did not revoke for retries (first retry after RETRY_DELAYS_MS[0]) and
 * hands it to the `provider-revocations` queue with that delay. Called by the delete path before the
 * purge. The row is written first: if the queue refuses, the cron finds the row (sweep).
 */
export async function queueProviderRevocation(
  env: unknown,
  input: QueuedRevocation,
  now = Date.now(),
): Promise<void> {
  const token = await symmetricEncrypt({ key: authSecret(env), data: input.token });
  const id = crypto.randomUUID();
  const due = nextAttemptAt(now, 1, now) ?? now;
  await db.insert(providerRevocation).values({
    id,
    provider: input.provider,
    clientId: input.clientId,
    token,
    tokenTypeHint: input.tokenTypeHint,
    userId: input.userId,
    email: input.email,
    attempts: 1,
    lastError: clip(input.error),
    createdAt: now,
    lastAttemptAt: now,
    nextAttemptAt: due,
  });
  await enqueueRevocations([id], delaySecondsUntil(due, now));
}

type RevocationRow = Pick<
  typeof providerRevocation.$inferSelect,
  | "id"
  | "provider"
  | "clientId"
  | "token"
  | "tokenTypeHint"
  | "userId"
  | "email"
  | "attempts"
  | "createdAt"
>;

export interface RevocationRun {
  attempted: number;
  revoked: number;
  retrying: number;
  failed: number;
}

export interface RetryRevocationsOptions {
  now?: number;
  fetch?: AppleFetch;
  /** Apple settings instead of the env's (tests, and local dev with the fake Apple). */
  appleSettings?: AppleSettings | null;
  limit?: number;
}

/** Claims due rows (a lease, so two senders never send one twice), oldest first. */
function claimDue(now: number, limit: number): Promise<Array<RevocationRow>> {
  const oldestDue = db
    .select({ id: providerRevocation.id })
    .from(providerRevocation)
    .where(lte(providerRevocation.nextAttemptAt, now))
    .orderBy(asc(providerRevocation.nextAttemptAt))
    .limit(limit);
  return db
    .update(providerRevocation)
    .set({ nextAttemptAt: now + DELIVERY_LEASE_MS })
    .where(inArray(providerRevocation.id, oldestDue))
    .returning(CLAIMED_FIELDS);
}

/** What a sender reads of a claimed row. */
const CLAIMED_FIELDS = {
  id: providerRevocation.id,
  provider: providerRevocation.provider,
  clientId: providerRevocation.clientId,
  token: providerRevocation.token,
  tokenTypeHint: providerRevocation.tokenTypeHint,
  userId: providerRevocation.userId,
  email: providerRevocation.email,
  attempts: providerRevocation.attempts,
  createdAt: providerRevocation.createdAt,
};

/**
 * Claims one row for its queue message when it is due (CLAIM_TOLERANCE_MS early at most). Null when
 * it is gone (revoked or given up) or not due (another sender's lease, or a duplicate message).
 */
async function claimOne(id: string, now: number): Promise<RevocationRow | null> {
  const [row] = await db
    .update(providerRevocation)
    .set({ nextAttemptAt: now + DELIVERY_LEASE_MS })
    .where(
      and(
        eq(providerRevocation.id, id),
        lte(providerRevocation.nextAttemptAt, now + CLAIM_TOLERANCE_MS),
      ),
    )
    .returning(CLAIMED_FIELDS);
  return row ?? null;
}

async function sendOnce(
  row: RevocationRow,
  env: unknown,
  options: RetryRevocationsOptions,
  now: number,
): Promise<string | null> {
  if (row.provider !== "apple") {
    return `No revoker for provider ${row.provider}`;
  }
  const settings =
    options.appleSettings === undefined ? readAppleSettings(env) : options.appleSettings;
  if (!settings) {
    return "Sign in with Apple is not set up on this server";
  }
  try {
    const token = await symmetricDecrypt({ key: authSecret(env), data: row.token });
    await revokeAppleToken(
      {
        clientId: row.clientId,
        clientSecret: await appleClientSecret(settings, row.clientId, now),
        token,
        tokenTypeHint: row.tokenTypeHint === "access_token" ? "access_token" : "refresh_token",
      },
      options.fetch,
    );
    return null;
  } catch (error) {
    return clip(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Sends the due rows: deleted and audited when the provider accepts, retried later with the
 * notices' backoff, or deleted and audited as failed once DELIVERY_RETRY_HOURS have passed since
 * the deletion.
 */
export async function retryProviderRevocations(
  env: unknown,
  options: RetryRevocationsOptions = {},
): Promise<RevocationRun> {
  const now = options.now ?? Date.now();
  const run: RevocationRun = { attempted: 0, revoked: 0, retrying: 0, failed: 0 };
  const claimed = await claimDue(now, options.limit ?? PROVIDER_REVOCATION_BATCH);
  for (const row of claimed) {
    run.attempted++;
    const outcome = await attemptRevocation(row, env, options, now);
    run[outcome.status]++;
  }
  return run;
}

type RevocationOutcome =
  | { status: "revoked" }
  | { status: "retrying"; nextAttemptAt: number }
  | { status: "failed" };

/**
 * One revoke of a claimed row: deleted and audited when the provider accepts; retried at the next
 * backoff step; or deleted and audited as failed once DELIVERY_RETRY_HOURS have passed since the
 * deletion. Shared by retryProviderRevocations and the queue consumer.
 */
async function attemptRevocation(
  row: RevocationRow,
  env: unknown,
  options: RetryRevocationsOptions,
  now: number,
): Promise<RevocationOutcome> {
  const error = await sendOnce(row, env, options, now);
  const attempts = row.attempts + 1;
  const label = PROVIDER_LABEL[row.provider] ?? row.provider;
  const who = row.email ?? row.userId;
  if (error === null) {
    await db.delete(providerRevocation).where(eq(providerRevocation.id, row.id));
    await logAudit({
      action: PROVIDER_REVOCATION_ACTIONS.revoked,
      actorEmail: null,
      target: row.clientId,
      detail: `${label} revoked ${row.clientId} for ${who} (id ${row.userId}) after ${attempts} attempts`,
    });
    return { status: "revoked" };
  }
  const next = nextAttemptAt(row.createdAt, attempts, now);
  if (next !== null) {
    await db
      .update(providerRevocation)
      .set({ attempts, lastError: error, lastAttemptAt: now, nextAttemptAt: next })
      .where(eq(providerRevocation.id, row.id));
    return { status: "retrying", nextAttemptAt: next };
  }
  await db.delete(providerRevocation).where(eq(providerRevocation.id, row.id));
  await logAudit({
    action: PROVIDER_REVOCATION_ACTIONS.failed,
    actorEmail: null,
    target: row.clientId,
    // Audit details hold 240 characters: the hint first, the error last.
    detail: `Gave up asking ${label} to revoke ${row.clientId} for ${who} after ${attempts} attempts in ${DELIVERY_RETRY_HOURS}h (they can remove Remy in Apple Account → Sign in with Apple): ${error}`,
  });
  return { status: "failed" };
}

// ---------------------------------------------------------------------------------------------
// The `provider-revocations` queue (src/queues/provider-revocations.ts)
// ---------------------------------------------------------------------------------------------

/** One message per queued revoke: the row's id. The encrypted token stays in D1. */
export interface RevocationMessage {
  id: string;
}

/** A message whose handling threw is retried after the lease it may have taken has expired. */
const AFTER_LEASE_SECONDS = DELIVERY_LEASE_MS / 1000 + 30;

/** Sends one message per row; false when there is no queue or it refused (the cron covers it). */
async function enqueueRevocations(
  ids: ReadonlyArray<string>,
  delaySeconds: number,
): Promise<boolean> {
  const queue = queueProducer("provider-revocations");
  if (!queue) {
    return false;
  }
  try {
    for (let start = 0; start < ids.length; start += SEND_BATCH_MAX) {
      await queue.sendBatch(
        ids.slice(start, start + SEND_BATCH_MAX).map((id) => ({ body: { id }, delaySeconds })),
      );
    }
    return true;
  } catch (error) {
    logger.warn("remy-id: the provider-revocations queue refused; the cron retries", { error });
    return false;
  }
}

/**
 * The `provider-revocations` queue consumer: each message is one row, claimed and sent on its own
 * (attemptRevocation); a failed revoke retries that message after the next backoff step. A message
 * with nothing to send (revoked, given up, or not due) is acknowledged.
 */
export async function retryRevocationMessages(
  batch: QueueBatch<RevocationMessage>,
  env: unknown,
  options: RetryRevocationsOptions = {},
): Promise<RevocationRun> {
  const run: RevocationRun = { attempted: 0, revoked: 0, retrying: 0, failed: 0 };
  for (const message of batch.messages) {
    const now = options.now ?? Date.now();
    try {
      const row = await claimOne(message.body.id, now);
      if (!row) {
        message.ack();
        continue;
      }
      run.attempted++;
      const outcome = await attemptRevocation(row, env, options, now);
      run[outcome.status]++;
      if (outcome.status === "retrying") {
        message.retry({ delaySeconds: delaySecondsUntil(outcome.nextAttemptAt, now) });
      } else {
        message.ack();
      }
    } catch (error) {
      logger.error("remy-id: a provider revoke failed to record; retrying its message", { error });
      message.retry({ delaySeconds: AFTER_LEASE_SECONDS });
    }
  }
  return run;
}

export interface RevocationSweep {
  /** Lost rows handed back to the queue. */
  requeued: number;
  /** Without a queue: what retryProviderRevocations sent instead. */
  direct: RevocationRun | null;
}

/**
 * The cron's part: a row SWEEP_GRACE_MS past due lost its message, so it is made due again and gets
 * a new one. Without a queue, sends every due row directly, as before the queue.
 */
export async function sweepProviderRevocations(
  env: unknown,
  options: RetryRevocationsOptions = {},
): Promise<RevocationSweep> {
  if (!queueProducer("provider-revocations")) {
    return { requeued: 0, direct: await retryProviderRevocations(env, options) };
  }
  const now = options.now ?? Date.now();
  const lost = lte(providerRevocation.nextAttemptAt, now - SWEEP_GRACE_MS);
  const oldestLost = db
    .select({ id: providerRevocation.id })
    .from(providerRevocation)
    .where(lost)
    .orderBy(asc(providerRevocation.nextAttemptAt))
    .limit(SWEEP_BATCH);
  const rearmed = await db
    .update(providerRevocation)
    .set({ nextAttemptAt: now })
    .where(and(lost, inArray(providerRevocation.id, oldestLost)))
    .returning({ id: providerRevocation.id });
  const ids = rearmed.map((row) => row.id);
  if (ids.length > 0 && !(await enqueueRevocations(ids, 0))) {
    return { requeued: 0, direct: await retryProviderRevocations(env, { ...options, now }) };
  }
  return { requeued: ids.length, direct: null };
}

/** What staff see of a queued revoke: its row without the token, and the provider's label. */
export type ProviderRevocationView = Pick<
  typeof providerRevocation.$inferSelect,
  | "id"
  | "provider"
  | "clientId"
  | "userId"
  | "email"
  | "attempts"
  | "lastError"
  | "createdAt"
  | "lastAttemptAt"
  | "nextAttemptAt"
> & { providerLabel: string };

/** Queued revokes, oldest first (for `audit notices`). */
export async function listProviderRevocations(limit = 50): Promise<Array<ProviderRevocationView>> {
  const rows = await db
    .select({
      id: providerRevocation.id,
      provider: providerRevocation.provider,
      clientId: providerRevocation.clientId,
      userId: providerRevocation.userId,
      email: providerRevocation.email,
      attempts: providerRevocation.attempts,
      lastError: providerRevocation.lastError,
      createdAt: providerRevocation.createdAt,
      lastAttemptAt: providerRevocation.lastAttemptAt,
      nextAttemptAt: providerRevocation.nextAttemptAt,
    })
    .from(providerRevocation)
    .orderBy(asc(providerRevocation.createdAt))
    .limit(limit);
  return rows.map((row) => ({
    ...row,
    providerLabel: PROVIDER_LABEL[row.provider] ?? row.provider,
  }));
}
