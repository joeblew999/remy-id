// Append-only audit log for auth and admin events, on Void's `db` (plans/typed-data.md): the table
// is `auditLog` in @schema (created by the migrations), queries are checked against it.
import { auditLog } from "@schema";
import { and, count, db, desc, gte, lt, not, or, sql } from "void/db";
import type { SQL } from "void/db";
import { AUDIT_ACTIONS } from "./admin-catalog";

export type AuditCategory = "auth" | "admin";
export type AuditOutcome = "success" | "failure";

export interface RequestMeta {
  ip: string | null;
  country: string | null;
  userAgent: string | null;
}

/** A row of the audit log, plus what classifyAuditEvent derives from its action. */
export type AuditEvent = typeof auditLog.$inferSelect & {
  category: AuditCategory;
  outcome: AuditOutcome;
};

export interface AuditSummary24h {
  total: number;
  succeeded: number;
  failed: number;
  auth: number;
  admin: number;
}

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
const isAuth: SQL = sql`substr(${auditLog.action}, 1, ${AUTH_ACTION_PREFIX.length}) = ${AUTH_ACTION_PREFIX}`;
const isFailure: SQL = sql`(${or(...FAILURE_MARKERS.map((m) => sql`instr(${auditLog.action}, ${m}) > 0`))})`;

function hydrate(row: typeof auditLog.$inferSelect): AuditEvent {
  return { ...row, ...classifyAuditEvent(row.action) };
}

export async function logAudit(event: {
  action: string;
  actorEmail?: string | null;
  target?: string | null;
  detail?: string | null;
  meta?: RequestMeta;
}): Promise<void> {
  try {
    await db.insert(auditLog).values({
      id: crypto.randomUUID(),
      action: event.action,
      actorEmail: sanitizeMeta(event.actorEmail, 160),
      target: sanitizeMeta(event.target, 160),
      detail: sanitizeMeta(event.detail, 240),
      ip: event.meta?.ip ?? null,
      country: event.meta?.country ?? null,
      userAgent: event.meta?.userAgent ?? null,
      createdAt: Date.now(),
    });
  } catch (error) {
    // Audit logging must never block sign-in or admin operations.
    // oxlint-disable-next-line no-console
    console.error("remy-id: audit log write failed", error);
  }
}

export async function pruneAudit(retentionDays = 90): Promise<number> {
  const safeDays = Math.min(Math.max(1, Math.floor(retentionDays)), 3650);
  const cutoff = Date.now() - safeDays * 24 * 60 * 60 * 1000;
  const deleted = await db
    .delete(auditLog)
    .where(lt(auditLog.createdAt, cutoff))
    .returning({ id: auditLog.id });
  return deleted.length;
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
  opts: ListAuditOptions = {},
): Promise<{ events: Array<AuditEvent>; matched: number; summary24h: AuditSummary24h }> {
  const safeLimit = Math.min(Math.max(1, Math.floor(opts.limit ?? 100)), 250);

  const conditions: Array<SQL> = [];
  if (opts.category) {
    conditions.push(opts.category === "auth" ? isAuth : not(isAuth));
  }
  if (opts.outcome) {
    conditions.push(opts.outcome === "failure" ? isFailure : not(isFailure));
  }
  const q = opts.search?.trim().toLowerCase() ?? "";
  if (q) {
    const searched = [
      auditLog.action,
      auditLog.actorEmail,
      auditLog.target,
      auditLog.detail,
      auditLog.ip,
    ].map((column) => sql`instr(lower(coalesce(${column}, '')), ${q}) > 0`);
    conditions.push(sql`(${or(...searched)})`);
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;

  const [events, [matched], [summary]] = await db.batch([
    db.select().from(auditLog).where(where).orderBy(desc(auditLog.createdAt)).limit(safeLimit),
    db.select({ n: count() }).from(auditLog).where(where),
    db
      .select({
        total: count(),
        failed: sql<number | null>`sum(case when ${isFailure} then 1 else 0 end)`,
        auth: sql<number | null>`sum(case when ${isAuth} then 1 else 0 end)`,
      })
      .from(auditLog)
      .where(gte(auditLog.createdAt, cutoff)),
  ]);

  const total = Number(summary?.total ?? 0);
  const failed = Number(summary?.failed ?? 0);
  const auth = Number(summary?.auth ?? 0);
  return {
    events: events.map(hydrate),
    matched: Number(matched?.n ?? 0),
    summary24h: { total, succeeded: total - failed, failed, auth, admin: total - auth },
  };
}

/** POST /api/audit and `audit.prune`: delete events older than `days` and record who did it. */
export async function pruneAuditLogged(
  days: number,
  actorEmail: string | null,
  meta?: RequestMeta,
): Promise<{ deleted: number; days: number }> {
  const deleted = await pruneAudit(days);
  await logAudit({
    action: AUDIT_ACTIONS.auditPruned,
    actorEmail,
    target: "audit_log",
    detail: `Removed ${deleted} events older than ${days} days`,
    meta,
  });
  return { deleted, days };
}
