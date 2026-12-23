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

export async function isClientStaffOnly(
  db: D1DatabaseLike | undefined,
  clientId: string,
): Promise<boolean> {
  if (!db || !clientId) {
    return false;
  }
  try {
    await ensureTable(db);
    const row = await db
      .prepare("SELECT staffOnly FROM client_policy WHERE clientId = ?")
      .bind(clientId)
      .first<{ staffOnly: number }>();
    return Boolean(row?.staffOnly);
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
