// What Remy ID keeps, and for how long: the daily cleanup job (src/crons/cleanup.ts). Without it
// these tables only grow. Better Auth deletes an expired session only when its cookie comes back
// and never deletes an expired app token, and the audit log is append-only.
//
// - sessions, verifications (email codes, OAuth state and codes), app access and refresh tokens,
//   client assertions and redeemed token-exchange tokens: deleted once expired;
// - Apple notice ids: deleted once Apple can no longer replay the notice (src/lib/apple.ts);
// - the audit log: rows older than AUDIT_RETENTION_DAYS (owner decision 2026-12-24: 30 days).
//
// Each DELETE removes at most CLEANUP_BATCH rows, found through an index on the expiry or creation
// time. That keeps every statement short: D1 runs one statement at a time, so sign-ins wait behind
// it. Measured on local D1 with 1M people (`bun run scale:seed`): 500 expired sessions take about
// 0.2–0.6 s (four indexes, and the app tokens that point at them are cleared too), 500 access tokens
// or audit rows under 0.1 s. A run stops after CLEANUP_BUDGET_MS or CLEANUP_MAX_STATEMENTS and the
// next day carries on.
import {
  oauthAccessTokenTable,
  oauthClientAssertionTable,
  oauthRefreshTokenTable,
  sessionTable,
  verificationTable,
} from "@auth-schema";
import { appleNotice, auditLog, tokenExchangeRedemption } from "@schema";
import { db, inArray, lt } from "void/db";
import { AUDIT_RETENTION_DAYS } from "./admin-catalog";
import { APPLE_NOTICE_MAX_AGE_SECONDS } from "../auth/apple-protocol";

/** Audit rows are kept this long: one constant with the prune's default (src/lib/admin-catalog.ts). */
export { AUDIT_RETENTION_DAYS };
/** Most rows one DELETE removes. */
export const CLEANUP_BATCH = 500;
/** Wall time one run may spend; the rest waits for the next run. */
export const CLEANUP_BUDGET_MS = 4 * 60 * 1000;
/** Most DELETEs one run sends (a Worker invocation may send 10,000 queries on Workers Paid). */
export const CLEANUP_MAX_STATEMENTS = 2000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The tables the job empties, in the order it visits them. */
export const CLEANUP_TABLES = [
  "session",
  "verification",
  "oauthAccessToken",
  "oauthRefreshToken",
  "oauthClientAssertion",
  "token_exchange_redemption",
  "apple_notice",
  "audit_log",
] as const;
export type CleanupTable = (typeof CLEANUP_TABLES)[number];

export interface CleanupOptions {
  /** The time rows are judged against (ms); tests move it. */
  now?: number;
  batch?: number;
  budgetMs?: number;
  maxStatements?: number;
}

export interface CleanupResult {
  /** Rows deleted per table. */
  deleted: Record<CleanupTable, number>;
  /** False when the run stopped at its budget with rows still due. */
  finished: boolean;
  statements: number;
  ms: number;
}

/**
 * One batch of each table: up to `n` rows due at `now`, found through the time column's index and
 * deleted by key (`DELETE … WHERE key IN (SELECT key … WHERE due < ? LIMIT n)`). Returns how many.
 */
function sweeps(now: number): Record<CleanupTable, (n: number) => Promise<number>> {
  const at = new Date(now);
  const s = sessionTable;
  const v = verificationTable;
  const a = oauthAccessTokenTable;
  const r = oauthRefreshTokenTable;
  const c = oauthClientAssertionTable;
  const x = tokenExchangeRedemption;
  const notice = appleNotice;
  // Same cutoff the replay store keeps (src/lib/apple.ts).
  const noticeBefore = now - (APPLE_NOTICE_MAX_AGE_SECONDS + 86_400) * 1000;
  const auditBefore = now - AUDIT_RETENTION_DAYS * DAY_MS;
  return {
    session: async (n) =>
      (
        await db
          .delete(s)
          .where(inArray(s.id, db.select({ id: s.id }).from(s).where(lt(s.expiresAt, at)).limit(n)))
          .returning({ id: s.id })
      ).length,
    verification: async (n) =>
      (
        await db
          .delete(v)
          .where(inArray(v.id, db.select({ id: v.id }).from(v).where(lt(v.expiresAt, at)).limit(n)))
          .returning({ id: v.id })
      ).length,
    oauthAccessToken: async (n) =>
      (
        await db
          .delete(a)
          .where(inArray(a.id, db.select({ id: a.id }).from(a).where(lt(a.expiresAt, at)).limit(n)))
          .returning({ id: a.id })
      ).length,
    oauthRefreshToken: async (n) =>
      (
        await db
          .delete(r)
          .where(inArray(r.id, db.select({ id: r.id }).from(r).where(lt(r.expiresAt, at)).limit(n)))
          .returning({ id: r.id })
      ).length,
    oauthClientAssertion: async (n) =>
      (
        await db
          .delete(c)
          .where(inArray(c.id, db.select({ id: c.id }).from(c).where(lt(c.expiresAt, at)).limit(n)))
          .returning({ id: c.id })
      ).length,
    token_exchange_redemption: async (n) =>
      (
        await db
          .delete(x)
          .where(
            inArray(x.key, db.select({ key: x.key }).from(x).where(lt(x.expiresAt, now)).limit(n)),
          )
          .returning({ key: x.key })
      ).length,
    // A few rows per Apple account event, so the table has no time index.
    apple_notice: async (n) =>
      (
        await db
          .delete(notice)
          .where(
            inArray(
              notice.jti,
              db
                .select({ jti: notice.jti })
                .from(notice)
                .where(lt(notice.receivedAt, noticeBefore))
                .limit(n),
            ),
          )
          .returning({ jti: notice.jti })
      ).length,
    audit_log: async (n) =>
      (
        await db
          .delete(auditLog)
          .where(
            inArray(
              auditLog.id,
              db
                .select({ id: auditLog.id })
                .from(auditLog)
                .where(lt(auditLog.createdAt, auditBefore))
                .limit(n),
            ),
          )
          .returning({ id: auditLog.id })
      ).length,
  };
}

/**
 * Deletes what is due, one batch per table in turn (a backlog in one table never starves the
 * others), until every table is clean or the run reaches its budget. Running it twice, or twice at
 * once, is harmless: it only deletes rows that are already due.
 */
export async function runCleanup(options: CleanupOptions = {}): Promise<CleanupResult> {
  const now = options.now ?? Date.now();
  const batch = Math.max(1, Math.floor(options.batch ?? CLEANUP_BATCH));
  const budgetMs = options.budgetMs ?? CLEANUP_BUDGET_MS;
  const maxStatements = options.maxStatements ?? CLEANUP_MAX_STATEMENTS;
  const started = Date.now();
  const batchOf = sweeps(now);
  const deleted: Record<CleanupTable, number> = {
    session: 0,
    verification: 0,
    oauthAccessToken: 0,
    oauthRefreshToken: 0,
    oauthClientAssertion: 0,
    token_exchange_redemption: 0,
    apple_notice: 0,
    audit_log: 0,
  };
  let pending: ReadonlyArray<CleanupTable> = CLEANUP_TABLES;
  let statements = 0;
  const spent = () => Date.now() - started >= budgetMs || statements >= maxStatements;
  while (pending.length > 0 && !spent()) {
    const stillDue: Array<CleanupTable> = [];
    for (const table of pending) {
      if (spent()) {
        stillDue.push(table);
        continue;
      }
      const n = await batchOf[table](batch);
      statements += 1;
      deleted[table] += n;
      if (n === batch) {
        stillDue.push(table);
      }
    }
    pending = stillDue;
  }
  return { deleted, finished: pending.length === 0, statements, ms: Date.now() - started };
}
