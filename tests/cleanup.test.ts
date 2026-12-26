// The daily cleanup job (server/crons/cleanup.ts → src/lib/retention.ts) on Void's local D1: it deletes
// only what is due, in batches, keeps going across batches and tables, and stops at its budget.
import { describe, expect, it } from "vite-plus/test";
import { AUDIT_RETENTION_DAYS, CLEANUP_TABLES, runCleanup } from "../server/lib/admin/retention";
import { insertClient } from "./auth-harness";
import { exec, row, setupTestEnv } from "./_env";

const fx = setupTestEnv();

const NOW = Date.UTC(2026, 11, 24, 3, 17);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const PAST = NOW - HOUR;
const FUTURE = NOW + HOUR;

async function count(table: string): Promise<number> {
  return (await row<{ n: number }>(fx.db, `SELECT count(*) AS n FROM "${table}"`))?.n ?? 0;
}

/** `n` rows in every table the job empties, half due at NOW and half not. */
async function seed(n: number): Promise<void> {
  const { clientId } = await insertClient(fx.db, "cleanup-app");
  await exec(
    fx.db,
    `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES ('u1', 'Person', 'person@example.com', 1, ?1, ?1)`,
    NOW - 400 * DAY,
  );
  for (let i = 0; i < n; i += 1) {
    const due = i % 2 === 0;
    const expiresAt = due ? PAST : FUTURE;
    await fx.db.batch([
      fx.db
        .prepare(
          `INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId)
           VALUES (?1, ?2, ?1, ?3, ?3, 'u1')`,
        )
        .bind(`s${i}`, expiresAt, NOW - DAY),
      fx.db
        .prepare(
          `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt)
           VALUES (?1, ?1, 'x', ?2, ?3, ?3)`,
        )
        .bind(`v${i}`, expiresAt, NOW - DAY),
      fx.db
        .prepare(
          `INSERT INTO oauthRefreshToken (id, token, clientId, userId, expiresAt, createdAt, scopes)
           VALUES (?1, ?1, ?2, 'u1', ?3, ?4, '["openid"]')`,
        )
        .bind(`r${i}`, clientId, due ? PAST : NOW + 30 * DAY, NOW - DAY),
      fx.db
        .prepare(
          `INSERT INTO oauthAccessToken (id, token, clientId, userId, expiresAt, createdAt, scopes)
           VALUES (?1, ?1, ?2, 'u1', ?3, ?4, '["openid"]')`,
        )
        .bind(`a${i}`, clientId, expiresAt, NOW - DAY),
      fx.db
        .prepare(`INSERT INTO oauthClientAssertion (id, expiresAt) VALUES (?1, ?2)`)
        .bind(`c${i}`, expiresAt),
      fx.db
        .prepare(
          `INSERT INTO token_exchange_redemption (key, clientId, expiresAt) VALUES (?1, ?2, ?3)`,
        )
        .bind(`x${i}`, clientId, expiresAt),
      fx.db
        .prepare(`INSERT INTO apple_notice (jti, issuedAt, receivedAt) VALUES (?1, ?2, ?2)`)
        .bind(`j${i}`, due ? NOW - 9 * DAY : NOW - DAY),
      fx.db
        .prepare(`INSERT INTO audit_log (id, action, createdAt) VALUES (?1, 'auth.sign_in', ?2)`)
        .bind(`l${i}`, due ? NOW - (AUDIT_RETENTION_DAYS + 1) * DAY : NOW - 29 * DAY),
    ]);
  }
}

describe("cleanup job (server/lib/retention.ts)", () => {
  it("deletes what is due in every table, across several batches, and keeps the rest", async () => {
    await seed(10);
    const run = await runCleanup({ now: NOW, batch: 2 });
    expect(run.finished).toBe(true);
    for (const table of CLEANUP_TABLES) {
      expect(run.deleted[table], table).toBe(5);
      expect(await count(table), table).toBe(5);
    }
    // 5 due rows at 2 a batch: 2 + 2 + 1, three statements per table.
    expect(run.statements).toBe(CLEANUP_TABLES.length * 3);
    // What is left is what was not due.
    expect(await row(fx.db, "SELECT id FROM session WHERE expiresAt < ?", NOW)).toBeNull();
    expect(
      await row(
        fx.db,
        "SELECT id FROM audit_log WHERE createdAt < ?",
        NOW - AUDIT_RETENTION_DAYS * DAY,
      ),
    ).toBeNull();
  });

  it("does nothing when nothing is due, and twice in a row is harmless", async () => {
    await seed(4);
    await runCleanup({ now: NOW });
    const again = await runCleanup({ now: NOW });
    expect(again.finished).toBe(true);
    expect(Object.values(again.deleted).every((n) => n === 0)).toBe(true);
    // One empty batch per table.
    expect(again.statements).toBe(CLEANUP_TABLES.length);
    expect(await count("session")).toBe(2);
  });

  it("stops at its statement budget and the next run carries on", async () => {
    await seed(10);
    const first = await runCleanup({ now: NOW, batch: 1, maxStatements: CLEANUP_TABLES.length });
    expect(first.finished).toBe(false);
    expect(first.statements).toBe(CLEANUP_TABLES.length);
    expect(await count("session")).toBe(9);
    const rest = await runCleanup({ now: NOW, batch: 1 });
    expect(rest.finished).toBe(true);
    expect(await count("session")).toBe(5);
    expect(await count("audit_log")).toBe(5);
  });

  it("keeps app tokens whose session expired (Better Auth clears their sessionId)", async () => {
    await seed(2);
    await exec(fx.db, "UPDATE oauthRefreshToken SET sessionId = 's0' WHERE id = 'r1'");
    await runCleanup({ now: NOW });
    expect(await row(fx.db, "SELECT sessionId FROM oauthRefreshToken WHERE id = 'r1'")).toEqual({
      sessionId: null,
    });
  });
});
