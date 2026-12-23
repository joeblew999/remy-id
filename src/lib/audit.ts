// Lightweight append-only audit log for auth & OAuth client events in remy-id.
// Uses CREATE TABLE IF NOT EXISTS plus safe column ensure so logging works across deployments.
import type { D1DatabaseLike } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";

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

/** `request.cf.country` on Cloudflare (absent in local dev, tests and on other runtimes). */
function cfCountryOf(request: Request): string | undefined {
  const cf: unknown = "cf" in request ? request.cf : undefined;
  return typeof cf === "object" && cf !== null && "country" in cf && typeof cf.country === "string"
    ? cf.country
    : undefined;
}

export function extractRequestMeta(source?: Request | Headers | null): RequestMeta {
  if (!source) {
    return { ip: null, country: null, userAgent: null };
  }
  // Told apart by shape, not `instanceof`, which is false for a Headers/Request from another realm or polyfill.
  const headers = "headers" in source ? source.headers : source;
  const cfCountry = "headers" in source ? cfCountryOf(source) : undefined;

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

/** Actions starting with this prefix are category "auth"; everything else is "admin". */
const AUTH_ACTION_PREFIX = "auth.";
/** An action containing any of these words is a "failure"; everything else is a "success". */
const FAILURE_MARKERS = ["failed", "denied", "blocked", "error"] as const;

export function classifyAuditEvent(action: string): {
  category: AuditCategory;
  outcome: AuditOutcome;
} {
  const category: AuditCategory = action.startsWith(AUTH_ACTION_PREFIX) ? "auth" : "admin";
  const failed = FAILURE_MARKERS.some((marker) => action.includes(marker));
  return { category, outcome: failed ? "failure" : "success" };
}

// The same rules as classifyAuditEvent, as SQL, so filters and counts run over the whole table.
// instr()/substr() are case-sensitive like String#includes/startsWith (LIKE would not be).
const SQL_IS_AUTH = `substr(action, 1, ${AUTH_ACTION_PREFIX.length}) = '${AUTH_ACTION_PREFIX}'`;
const SQL_IS_FAILURE = `(${FAILURE_MARKERS.map((m) => `instr(action, '${m}') > 0`).join(" OR ")})`;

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

/**
 * Newest events matching the filters, the exact number of matches, and the exact 24h summary.
 * Filtering, search and counting run in SQL over the whole audit_log (plans/alignment.md D7);
 * only the returned page is limited (1..250).
 */
export async function listAudit(
  db: D1DatabaseLike,
  opts: ListAuditOptions = {},
): Promise<{ events: Array<AuditEvent>; matched: number; summary24h: AuditSummary24h }> {
  await ensureTable(db);
  const safeLimit = Math.min(Math.max(1, Math.floor(opts.limit ?? 100)), 250);

  const conditions: Array<string> = [];
  const values: Array<unknown> = [];
  if (opts.category) {
    conditions.push(opts.category === "auth" ? SQL_IS_AUTH : `NOT (${SQL_IS_AUTH})`);
  }
  if (opts.outcome) {
    conditions.push(opts.outcome === "failure" ? SQL_IS_FAILURE : `NOT ${SQL_IS_FAILURE}`);
  }
  const q = opts.search?.trim().toLowerCase() ?? "";
  if (q) {
    values.push(q);
    const p = `?${values.length}`;
    conditions.push(
      `(${["action", "actorEmail", "target", "detail", "ip"]
        .map((col) => `instr(lower(coalesce(${col}, '')), ${p}) > 0`)
        .join(" OR ")})`,
    );
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;

  const [res, matchedRow, summaryRow] = await Promise.all([
    db
      .prepare(
        `SELECT id, action, actorEmail, target, detail, ip, country, userAgent, createdAt
         FROM audit_log ${where} ORDER BY createdAt DESC LIMIT ?${values.length + 1}`,
      )
      .bind(...values, safeLimit)
      .all<AuditRow>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM audit_log ${where}`)
      .bind(...values)
      .first<{ n: number | null }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN ${SQL_IS_FAILURE} THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN ${SQL_IS_AUTH} THEN 1 ELSE 0 END) AS auth
         FROM audit_log WHERE createdAt >= ?`,
      )
      .bind(cutoff)
      .first<{ total: number | null; failed: number | null; auth: number | null }>(),
  ]);

  const total = Number(summaryRow?.total ?? 0);
  const failed = Number(summaryRow?.failed ?? 0);
  const auth = Number(summaryRow?.auth ?? 0);
  return {
    events: (res.results ?? []).map(hydrate),
    matched: Number(matchedRow?.n ?? 0),
    summary24h: { total, succeeded: total - failed, failed, auth, admin: total - auth },
  };
}

/** POST /api/audit and `audit.prune`: delete events older than `days` and record who did it. */
export async function pruneAuditLogged(
  db: D1DatabaseLike,
  days: number,
  actorEmail: string | null,
  meta?: RequestMeta,
): Promise<{ deleted: number; days: number }> {
  const deleted = await pruneAudit(db, days);
  await logAudit(db, {
    action: AUDIT_ACTIONS.auditPruned,
    actorEmail,
    target: "audit_log",
    detail: `Removed ${deleted} events older than ${days} days`,
    meta,
  });
  return { deleted, days };
}
