// Lightweight append-only audit log for auth & OAuth client events in remy-id.
// Uses CREATE TABLE IF NOT EXISTS so logging works safely across deployments.
import type { D1DatabaseLike } from "./admin";

export type AuditCategory = "auth" | "admin";
export type AuditOutcome = "success" | "failure";

export interface AuditEvent {
  id: string;
  action: string;
  actorEmail: string | null;
  target: string | null;
  detail: string | null;
  createdAt: number;
  category: AuditCategory;
  outcome: AuditOutcome;
}

export interface AuditSummary24h {
  total: number;
  succeeded: number;
  failed: number;
  auth: number;
  admin: number;
}

interface AuditRow {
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

export function classifyAuditEvent(action: string): { category: AuditCategory; outcome: AuditOutcome } {
  const category: AuditCategory = action.startsWith("auth.") ? "auth" : "admin";
  const failed =
    action.includes("failed") || action.includes("denied") || action.includes("blocked") || action.includes("error");
  return { category, outcome: failed ? "failure" : "success" };
}

function hydrate(row: AuditRow): AuditEvent {
  const { category, outcome } = classifyAuditEvent(row.action);
  return { ...row, category, outcome };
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

export interface ListAuditOptions {
  limit?: number;
  category?: AuditCategory | null;
  outcome?: AuditOutcome | null;
  search?: string | null;
}

export async function listAudit(
  db: D1DatabaseLike,
  opts: ListAuditOptions = {},
): Promise<{ events: AuditEvent[]; summary24h: AuditSummary24h }> {
  await ensureTable(db);
  const safeLimit = Math.min(Math.max(1, Math.floor(opts.limit ?? 100)), 250);
  const res = await db
    .prepare(
      "SELECT id, action, actorEmail, target, detail, createdAt FROM audit_log ORDER BY createdAt DESC LIMIT ?",
    )
    .bind(250)
    .all<AuditRow>();

  const all = (res.results ?? []).map(hydrate);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const summary24h: AuditSummary24h = { total: 0, succeeded: 0, failed: 0, auth: 0, admin: 0 };
  for (const ev of all) {
    if (ev.createdAt >= cutoff) {
      summary24h.total += 1;
      if (ev.outcome === "failure") {
        summary24h.failed += 1;
      } else {
        summary24h.succeeded += 1;
      }
      if (ev.category === "auth") {
        summary24h.auth += 1;
      } else {
        summary24h.admin += 1;
      }
    }
  }

  const q = opts.search?.trim().toLowerCase() ?? "";
  const filtered = all
    .filter((ev) => !opts.category || ev.category === opts.category)
    .filter((ev) => !opts.outcome || ev.outcome === opts.outcome)
    .filter((ev) => {
      if (!q) {
        return true;
      }
      return (
        ev.action.toLowerCase().includes(q) ||
        (ev.actorEmail?.toLowerCase().includes(q) ?? false) ||
        (ev.target?.toLowerCase().includes(q) ?? false) ||
        (ev.detail?.toLowerCase().includes(q) ?? false)
      );
    })
    .slice(0, safeLimit);

  return { events: filtered, summary24h };
}
