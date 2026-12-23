// Lightweight append-only audit log for auth & OAuth client events in remy-id.
// Uses CREATE TABLE IF NOT EXISTS plus safe column ensure so logging works across deployments.
import type { D1DatabaseLike } from "./admin";

export type AuditCategory = "auth" | "admin";
export type AuditOutcome = "success" | "failure";

export interface RequestMeta {
  ip: string | null;
  country: string | null;
  userAgent: string | null;
}

export interface AuditEvent {
  id: string;
  action: string;
  actorEmail: string | null;
  target: string | null;
  detail: string | null;
  ip: string | null;
  country: string | null;
  userAgent: string | null;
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
  ip: string | null;
  country: string | null;
  userAgent: string | null;
  createdAt: number;
}

const CREATE_AUDIT_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY NOT NULL,
  action TEXT NOT NULL,
  actorEmail TEXT,
  target TEXT,
  detail TEXT,
  ip TEXT,
  country TEXT,
  userAgent TEXT,
  createdAt INTEGER NOT NULL
)`;

const EXTRA_COLUMNS = ["ip", "country", "userAgent"] as const;

let ensured = false;

function sanitizeMeta(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) {
    return null;
  }
  // Strip ASCII control characters and collapse length.
  let cleaned = "";
  for (let i = 0; i < raw.length && cleaned.length < maxLen; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += raw[i];
    }
  }
  const trimmed = cleaned.trim();
  return trimmed ? trimmed : null;
}

export function extractRequestMeta(source?: Request | Headers | null): RequestMeta {
  if (!source) {
    return { ip: null, country: null, userAgent: null };
  }
  const headers = source instanceof Headers ? source : source.headers;
  const cfCountry =
    !(source instanceof Headers) && "cf" in source
      ? (source as { cf?: { country?: string } }).cf?.country
      : undefined;

  const rawIp =
    headers.get("cf-connecting-ip") ?? headers.get("x-forwarded-for")?.split(",")[0] ?? null;
  const rawCountry = cfCountry ?? headers.get("cf-ipcountry") ?? null;
  const rawUa = headers.get("user-agent") ?? null;

  return {
    ip: sanitizeMeta(rawIp, 64),
    country: sanitizeMeta(rawCountry, 8),
    userAgent: sanitizeMeta(rawUa, 180),
  };
}

async function ensureTable(db: D1DatabaseLike): Promise<void> {
  if (ensured) {
    return;
  }
  await db.prepare(CREATE_AUDIT_TABLE_SQL).all();
  for (const col of EXTRA_COLUMNS) {
    try {
      await db.prepare(`ALTER TABLE audit_log ADD COLUMN ${col} TEXT`).all();
    } catch {
      // Column already exists.
    }
  }
  ensured = true;
}

export function classifyAuditEvent(action: string): {
  category: AuditCategory;
  outcome: AuditOutcome;
} {
  const category: AuditCategory = action.startsWith("auth.") ? "auth" : "admin";
  const failed =
    action.includes("failed") ||
    action.includes("denied") ||
    action.includes("blocked") ||
    action.includes("error");
  return { category, outcome: failed ? "failure" : "success" };
}

function hydrate(row: AuditRow): AuditEvent {
  const { category, outcome } = classifyAuditEvent(row.action);
  return {
    id: row.id,
    action: row.action,
    actorEmail: row.actorEmail,
    target: row.target,
    detail: row.detail,
    ip: row.ip ?? null,
    country: row.country ?? null,
    userAgent: row.userAgent ?? null,
    createdAt: row.createdAt,
    category,
    outcome,
  };
}

export async function logAudit(
  db: D1DatabaseLike | undefined,
  event: {
    action: string;
    actorEmail?: string | null;
    target?: string | null;
    detail?: string | null;
    meta?: RequestMeta;
  },
): Promise<void> {
  if (!db) {
    return;
  }
  try {
    await ensureTable(db);
    await db
      .prepare(
        "INSERT INTO audit_log (id, action, actorEmail, target, detail, ip, country, userAgent, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        crypto.randomUUID(),
        event.action,
        sanitizeMeta(event.actorEmail, 160),
        sanitizeMeta(event.target, 160),
        sanitizeMeta(event.detail, 240),
        event.meta?.ip ?? null,
        event.meta?.country ?? null,
        event.meta?.userAgent ?? null,
        Date.now(),
      )
      .run();
  } catch (error) {
    // Audit logging must never block sign-in or admin operations.
    // oxlint-disable-next-line no-console
    console.error("remy-id: audit log write failed", error);
  }
}

export async function pruneAudit(db: D1DatabaseLike, retentionDays = 90): Promise<number> {
  await ensureTable(db);
  const safeDays = Math.min(Math.max(1, Math.floor(retentionDays)), 3650);
  const cutoff = Date.now() - safeDays * 24 * 60 * 60 * 1000;
  const before = await db
    .prepare("SELECT COUNT(*) as count FROM audit_log WHERE createdAt < ?")
    .bind(cutoff)
    .first<{ count: number }>();
  const count = Number(before?.count ?? 0);
  if (count > 0) {
    await db.prepare("DELETE FROM audit_log WHERE createdAt < ?").bind(cutoff).run();
  }
  return count;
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
): Promise<{ events: Array<AuditEvent>; summary24h: AuditSummary24h }> {
  await ensureTable(db);
  const safeLimit = Math.min(Math.max(1, Math.floor(opts.limit ?? 100)), 250);
  const res = await db
    .prepare(
      "SELECT id, action, actorEmail, target, detail, ip, country, userAgent, createdAt FROM audit_log ORDER BY createdAt DESC LIMIT ?",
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
        (ev.detail?.toLowerCase().includes(q) ?? false) ||
        (ev.ip?.toLowerCase().includes(q) ?? false)
      );
    })
    .slice(0, safeLimit);

  return { events: filtered, summary24h };
}
