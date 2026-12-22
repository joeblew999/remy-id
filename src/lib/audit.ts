// Lightweight append-only audit log for auth & OAuth client events in remy-id.
// Uses CREATE TABLE IF NOT EXISTS so logging works safely across deployments.
import type { D1DatabaseLike } from "./admin";

export interface AuditEvent {
  id: string;
  action: string;
  actorEmail: string | null;
  target: string | null;
  detail: string | null;
  createdAt: number;
}

const CREATE_AUDIT_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY NOT NULL,
  action TEXT NOT NULL,
  actorEmail TEXT,
  target TEXT,
  detail TEXT,
  createdAt INTEGER NOT NULL
)`;

let ensured = false;

async function ensureTable(db: D1DatabaseLike): Promise<void> {
  if (ensured) {
    return;
  }
  await db.prepare(CREATE_AUDIT_TABLE_SQL).all();
  ensured = true;
}

export async function logAudit(
  db: D1DatabaseLike | undefined,
  event: {
    action: string;
    actorEmail?: string | null;
    target?: string | null;
    detail?: string | null;
  },
): Promise<void> {
  if (!db) {
    return;
  }
  try {
    await ensureTable(db);
    await db
      .prepare(
        "INSERT INTO audit_log (id, action, actorEmail, target, detail, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(
        crypto.randomUUID(),
        event.action,
        event.actorEmail ?? null,
        event.target ?? null,
        event.detail ?? null,
        Date.now(),
      )
      .run();
  } catch (err) {
    // Audit logging must never block sign-in or admin operations.
    // oxlint-disable-next-line no-console
    console.error("remy-id: audit log write failed", err);
  }
}

export async function listAudit(db: D1DatabaseLike, limit = 100): Promise<AuditEvent[]> {
  await ensureTable(db);
  const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 250);
  const res = await db
    .prepare(
      "SELECT id, action, actorEmail, target, detail, createdAt FROM audit_log ORDER BY createdAt DESC LIMIT ?",
    )
    .bind(safeLimit)
    .all<AuditEvent>();
  return res.results ?? [];
}
