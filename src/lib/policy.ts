// Lightweight per-client access policy stored outside Better Auth's oauthClient table.
import type { D1DatabaseLike } from "./admin";

const CREATE_POLICY_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS client_policy (
  clientId TEXT PRIMARY KEY NOT NULL,
  staffOnly INTEGER NOT NULL DEFAULT 0,
  updatedAt INTEGER NOT NULL
)`;

let ensured = false;

async function ensureTable(db: D1DatabaseLike): Promise<void> {
  if (ensured) {
    return;
  }
  await db.prepare(CREATE_POLICY_TABLE_SQL).all();
  ensured = true;
}

export async function getClientPolicyMap(db: D1DatabaseLike): Promise<Map<string, boolean>> {
  await ensureTable(db);
  const res = await db
    .prepare("SELECT clientId, staffOnly FROM client_policy")
    .all<{ clientId: string; staffOnly: number }>();
  const map = new Map<string, boolean>();
  for (const row of res.results ?? []) {
    map.set(row.clientId, Boolean(row.staffOnly));
  }
  return map;
}

// Test sign-in (plans/remy-sport-on-remy-id.md N2). The column comes from the migration
// (src/db/schema/policy.ts); the runtime CREATE above keeps the table's first shape so that
// migration still applies cleanly on a database the runtime created first.

/** Clients with test sign-in on. A failed read lists none (the gate then refuses test identities). */
export async function getTestSignInClients(db: D1DatabaseLike): Promise<Set<string>> {
  try {
    await ensureTable(db);
    const res = await db
      .prepare("SELECT clientId FROM client_policy WHERE testSignIn = 1")
      .all<{ clientId: string }>();
    return new Set((res.results ?? []).map((row) => row.clientId));
  } catch {
    return new Set();
  }
}

/** Whether test identities may sign in to this client; false when it can't be read (fail closed). */
export async function readClientTestSignIn(
  db: D1DatabaseLike | undefined,
  clientId: string,
): Promise<boolean> {
  if (!db || !clientId) {
    return false;
  }
  try {
    await ensureTable(db);
    const row = await db
      .prepare("SELECT testSignIn FROM client_policy WHERE clientId = ?")
      .bind(clientId)
      .first<{ testSignIn: number }>();
    return Boolean(row?.testSignIn);
  } catch {
    return false;
  }
}

export async function setClientTestSignIn(
  db: D1DatabaseLike,
  clientId: string,
  testSignIn: boolean,
): Promise<void> {
  await ensureTable(db);
  await db
    .prepare(
      `INSERT INTO client_policy (clientId, staffOnly, testSignIn, updatedAt)
       VALUES (?, 0, ?, ?)
       ON CONFLICT(clientId) DO UPDATE SET testSignIn = excluded.testSignIn, updatedAt = excluded.updatedAt`,
    )
    .bind(clientId, testSignIn ? 1 : 0, Date.now())
    .run();
}

/** Whether the client is staff-only. A failed read throws: access gates treat that as staff-only. */
export async function readClientStaffOnly(db: D1DatabaseLike, clientId: string): Promise<boolean> {
  await ensureTable(db);
  const row = await db
    .prepare("SELECT staffOnly FROM client_policy WHERE clientId = ?")
    .bind(clientId)
    .first<{ staffOnly: number }>();
  return Boolean(row?.staffOnly);
}

/** For display (admin pages, setup status): a failed read shows the client as open. */
export async function isClientStaffOnly(
  db: D1DatabaseLike | undefined,
  clientId: string,
): Promise<boolean> {
  if (!db || !clientId) {
    return false;
  }
  try {
    return await readClientStaffOnly(db, clientId);
  } catch {
    return false;
  }
}

export async function setClientStaffOnly(
  db: D1DatabaseLike,
  clientId: string,
  staffOnly: boolean,
): Promise<void> {
  await ensureTable(db);
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO client_policy (clientId, staffOnly, updatedAt)
       VALUES (?, ?, ?)
       ON CONFLICT(clientId) DO UPDATE SET staffOnly = excluded.staffOnly, updatedAt = excluded.updatedAt`,
    )
    .bind(clientId, staffOnly ? 1 : 0, now)
    .run();
}
