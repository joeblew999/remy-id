// Append-only audit log for auth and admin events, on Void's `db` (plans/typed-data.md): the table
// is `auditLog` in @schema (created by the migrations), queries are checked against it.
//
// Two writers (plans/void-follow-ups.md item 2):
//   - the audit door (src/app/rpc.ts): every write and destructive oRPC procedure, whatever the
//     transport, writes `pending` with openAudit() BEFORE its handler runs (a failed insert stops
//     the change: fail closed), then closeAudit() marks it `success` or `failed` with the oRPC code.
//     Domain code describes what it did on the call's AuditNote (recordAudit): one row per call.
//   - logAudit(): events outside a procedure (Better Auth hooks, crons, Apple's notices), written
//     already closed, and never blocking (fail open).
import { auditLog } from "@schema";
import { and, count, db, eq, gte, inArray, lt, or, sql } from "void/db";
import type { SQL } from "void/db";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { cappedCount, keyset, pageLimit, walkOrder, walksOrder } from "../shared/keyset";
import { logEvent } from "../shared/log";
import { COUNT_CAP } from "../shared/paging";
import { PROVIDER_NAME } from "../auth/sign-in-method-types";

export type AuditCategory = "auth" | "admin";
export type AuditOutcome = "success" | "failure";
export type AuditStatus = (typeof auditLog.$inferSelect)["status"];

export interface RequestMeta {
  ip: string | null;
  country: string | null;
  userAgent: string | null;
}

/** A row of the audit log, plus its category (from its action) and outcome (from its status). */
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
/**
 * logAudit's events (outside a procedure) name a failure with one of these words; their row's
 * status says so. Door rows carry the real outcome.
 */
const FAILURE_MARKERS = ["failed", "denied", "blocked", "error"] as const;

/** The status logAudit writes for an event outside a procedure. */
export function eventStatus(action: string): "success" | "failed" {
  return FAILURE_MARKERS.some((marker) => action.includes(marker)) ? "failed" : "success";
}

/** Category from the action, outcome from the status: only a closed success is a "success". */
export function classifyAuditEvent(row: { action: string; status: AuditStatus }): {
  category: AuditCategory;
  outcome: AuditOutcome;
} {
  const category: AuditCategory = row.action.startsWith(AUTH_ACTION_PREFIX) ? "auth" : "admin";
  return { category, outcome: row.status === "success" ? "success" : "failure" };
}

// The same rules as classifyAuditEvent, as SQL, so filters and counts run over the whole table,
// each through an index. "Starts with auth." is the range ["auth.", "auth/") of audit_log_action_idx
// ("/" follows "." in code order), case-sensitive like String#startsWith (LIKE would not be). The
// outcome is a status list on audit_log_status_createdAt_idx: a pending row (a change whose outcome
// was never recorded) counts as a failure, it needs a look.
const AUTH_ACTION_END = `${AUTH_ACTION_PREFIX.slice(0, -1)}${String.fromCodePoint(
  (AUTH_ACTION_PREFIX.codePointAt(AUTH_ACTION_PREFIX.length - 1) ?? 0) + 1,
)}`;
/** Every status but "success" (AUDIT_STATUSES in src/db/schema/audit.ts). */
const FAILURE_STATUSES: Array<AuditStatus> = ["pending", "failed"];

/** Category and outcome as SQL; `walk`: for a page that walks the createdAt index (keyset.ts). */
function categorySql(category: AuditCategory, walk = false): SQL {
  const action = walkOrder(auditLog.action, walk);
  return category === "auth"
    ? sql`(${and(gte(action, AUTH_ACTION_PREFIX), lt(action, AUTH_ACTION_END))})`
    : sql`(${or(lt(action, AUTH_ACTION_PREFIX), gte(action, AUTH_ACTION_END))})`;
}

function outcomeSql(outcome: AuditOutcome, walk = false): SQL {
  const status = walkOrder(auditLog.status, walk);
  return outcome === "failure"
    ? sql`(${inArray(status, FAILURE_STATUSES)})`
    : sql`(${eq(status, "success")})`;
}

const isAuth = categorySql("auth");
const isFailure = outcomeSql("failure");

function hydrate(row: typeof auditLog.$inferSelect): AuditEvent {
  return { ...row, ...classifyAuditEvent(row) };
}

/** Readable detail of a row: logAudit's, and the door's (several parts plus an error, so longer). */
const DETAIL_MAX = 240;
const DOOR_DETAIL_MAX = 480;

export interface AuditEventInput {
  action: string;
  actorEmail?: string | null;
  target?: string | null;
  detail?: string | null;
  meta?: RequestMeta;
}

/**
 * An event outside a procedure (Better Auth hooks, crons, Apple's notices), or domain code called
 * directly: its own closed row. Never throws: audit logging must not block sign-in.
 */
export async function logAudit(event: AuditEventInput): Promise<void> {
  const id = crypto.randomUUID();
  // Each event is also one log line (src/lib/log.ts): its action, outcome, row id and, for a
  // sign-in, the method. Never the actor, target, words or request meta.
  const method = event.target && isSignInMethod(event.target) ? event.target : null;
  try {
    await db.insert(auditLog).values({
      id,
      action: event.action,
      actorEmail: sanitizeMeta(event.actorEmail, 160),
      target: sanitizeMeta(event.target, 160),
      detail: sanitizeMeta(event.detail, DETAIL_MAX),
      ip: event.meta?.ip ?? null,
      country: event.meta?.country ?? null,
      userAgent: event.meta?.userAgent ?? null,
      createdAt: Date.now(),
      status: eventStatus(event.action),
    });
    logEvent(event.action, {
      outcome: eventStatus(event.action) === "success" ? "ok" : "failed",
      auditId: id,
      method,
    });
  } catch (error) {
    // Audit logging must never block sign-in or admin operations.
    logEvent(event.action, { outcome: "error", code: "audit_write_failed", method, error });
  }
}

/** The audit target of a sign-in event when it names the method: "email-otp", "google", "apple". */
function isSignInMethod(target: string): boolean {
  return target === "email-otp" || Object.hasOwn(PROVIDER_NAME, target);
}

// ---------------------------------------------------------------------------------------------
// The audit door (src/app/rpc.ts)
// ---------------------------------------------------------------------------------------------

/**
 * What one procedure call says about itself for its door row, filled in by domain code through
 * recordAudit. `action` is the exact event (client.disabled for clients.update); the row keeps the
 * procedure path when nothing names one. `details` are the readable words, in order.
 */
export interface AuditNote {
  action: string | null;
  details: Array<string>;
}

export function auditNote(): AuditNote {
  return { action: null, details: [] };
}

/**
 * Domain code's audit event. Inside a procedure (`note` given) it goes on the door's row: the
 * event named last is the row's action (an outer change names it after the inner ones it made,
 * e.g. users.disable after revoking sessions), unless `names: false` (an aside, like an events URL
 * saved with a client: words only). Without a note (crons, Apple's notices, tests calling domain
 * code) it is its own row, as logAudit.
 */
export async function recordAudit(
  note: AuditNote | undefined,
  event: AuditEventInput,
  how: { names?: boolean } = {},
): Promise<void> {
  if (!note) {
    await logAudit(event);
    return;
  }
  if (how.names !== false || note.action === null) {
    note.action = event.action;
  }
  if (event.detail) {
    note.details.push(event.detail);
  }
}

export interface AuditIntent {
  /** The oRPC procedure path, e.g. "clients.update". */
  procedure: string;
  actorEmail: string | null;
  /** The id the procedure's audit target declaration names (src/contract/access.ts). */
  target: string | null;
  meta: RequestMeta;
}

/**
 * Writes the door's `pending` row before a change and returns its id. Throws when the row can't be
 * written: the caller must not make the change (fail closed, as Void's executeAuditedMutation).
 */
export async function openAudit(intent: AuditIntent): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(auditLog).values({
    id,
    action: intent.procedure,
    procedure: intent.procedure,
    status: "pending",
    actorEmail: sanitizeMeta(intent.actorEmail, 160),
    target: sanitizeMeta(intent.target, 160),
    detail: null,
    ip: intent.meta.ip,
    country: intent.meta.country,
    userAgent: intent.meta.userAgent,
    createdAt: Date.now(),
  });
  return id;
}

export interface AuditClose {
  procedure: string;
  status: "success" | "failed";
  note: AuditNote;
  /** The oRPC error code of a failure. */
  code?: string | null;
  /** The error the caller was shown (an ORPCError's message), kept after the note's words. */
  error?: string | null;
  /** A target learnt from the output (the declared field, when the input left it out). */
  target?: string | null;
}

/**
 * Closes the door's row with the outcome, the action domain code named (else the procedure path)
 * and its words. Throws when the update fails; the door logs that and keeps the change's own
 * outcome, and the row stays `pending`, the sign to look.
 */
export async function closeAudit(id: string, close: AuditClose): Promise<void> {
  const words = [...close.note.details, ...(close.error ? [close.error] : [])].join("; ");
  const target = close.target === undefined ? {} : { target: sanitizeMeta(close.target, 160) };
  await db
    .update(auditLog)
    .set({
      status: close.status,
      code: close.status === "failed" ? (close.code ?? null) : null,
      action: close.note.action ?? close.procedure,
      detail: sanitizeMeta(words, DOOR_DETAIL_MAX),
      ...target,
    })
    .where(and(eq(auditLog.id, id), eq(auditLog.status, "pending")));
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
  cursor?: string | null;
  limit?: number | null;
  category?: AuditCategory | null;
  outcome?: AuditOutcome | null;
  search?: string | null;
}

/** Newest first; events of the same millisecond by id (index audit_log_createdAt_id_idx). */
const AUDIT_ORDER = keyset<{ createdAt: number; id: string }>("audit", [
  { key: auditLog.createdAt, order: "desc", kind: "number", of: (event) => event.createdAt },
  { key: auditLog.id, order: "desc", kind: "string", of: (event) => event.id },
]);

/** Sorts after every character, so `[prefix, prefix + PREFIX_END)` is "starts with prefix". */
const PREFIX_END = "\u{10FFFF}";

/**
 * Events whose actor or target is exactly the search (as typed, or lower-case: addresses are
 * stored lower-case) or whose action starts with it: each term through its own index
 * (audit_log_actorEmail_idx, audit_log_target_idx, audit_log_action_idx), never a scan of the log.
 * `walk`: the same match for a page that walks the createdAt index instead (src/lib/keyset.ts).
 */
export function auditSearch(raw: string, walk = false): SQL | undefined {
  const q = raw.trim();
  if (!q) {
    return undefined;
  }
  const exact = [...new Set([q, q.toLowerCase()])];
  const prefix = q.toLowerCase();
  const actor = walkOrder(auditLog.actorEmail, walk);
  const target = walkOrder(auditLog.target, walk);
  const action = walkOrder(auditLog.action, walk);
  return or(
    inArray(actor, exact),
    inArray(target, exact),
    and(gte(action, prefix), lt(action, `${prefix}${PREFIX_END}`)),
  );
}

/**
 * One page of events (newest first) matching the filters, how many match, and the 24h summary,
 * every count stopping at COUNT_CAP (src/lib/keyset.ts). The summary reads the last 24 hours'
 * newest COUNT_CAP events through the createdAt index: exact below the cap. A bad cursor throws
 * AdminError 400.
 */
export async function listAudit(opts: ListAuditOptions = {}): Promise<{
  items: Array<AuditEvent>;
  nextCursor: string | null;
  matched: number;
  summary24h: AuditSummary24h;
}> {
  const limit = pageLimit(opts.limit);

  const { category, outcome } = opts;
  const search = opts.search ?? "";
  // With a search, its exact values are the index to use: category and outcome only filter what
  // it found (without planner statistics SQLite would otherwise pick the broad status index).
  const searching = search.trim() !== "";
  /** The filters and the search, through their indexes, or (`walk`) for a walk of createdAt. */
  const filtered = (walk: boolean) =>
    and(
      category ? categorySql(category, walk || searching) : undefined,
      outcome ? outcomeSql(outcome, walk || searching) : undefined,
      auditSearch(search, walk),
    );
  const where = filtered(false);
  const after = AUDIT_ORDER.after(opts.cursor);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const recent = db
    .select({
      failed: sql<number>`case when ${isFailure} then 1 else 0 end`.as("failed"),
      auth: sql<number>`case when ${isAuth} then 1 else 0 end`.as("auth"),
    })
    .from(auditLog)
    .where(gte(auditLog.createdAt, cutoff))
    .orderBy(...AUDIT_ORDER.orderBy)
    .limit(COUNT_CAP)
    .as("recent");

  const pageQuery = (pageWhere: SQL | undefined) =>
    db
      .select()
      .from(auditLog)
      .where(and(pageWhere, after))
      .orderBy(...AUDIT_ORDER.orderBy)
      .limit(limit + 1);
  const summaryQuery = db
    .select({
      total: count(),
      failed: sql<number | null>`sum(${recent.failed})`,
      auth: sql<number | null>`sum(${recent.auth})`,
    })
    .from(recent);

  // A filtered page is chosen by how many matched (src/lib/keyset.ts walksOrder): few are found
  // through the filters' indexes and sorted, many by walking newest-first. So it waits for the
  // count; without a filter, everything goes in one batch.
  const [rowsNow, [matched], [summary]] = await db.batch([
    pageQuery(where ? sql`0` : undefined),
    cappedCount(auditLog, where),
    summaryQuery,
  ]);
  const rows = !where ? rowsNow : await pageQuery(filtered(walksOrder(Number(matched?.n ?? 0))));

  const page = AUDIT_ORDER.page(rows, limit);
  const total = Number(summary?.total ?? 0);
  const failed = Number(summary?.failed ?? 0);
  const auth = Number(summary?.auth ?? 0);
  return {
    items: page.items.map(hydrate),
    nextCursor: page.nextCursor,
    matched: Number(matched?.n ?? 0),
    summary24h: { total, succeeded: total - failed, failed, auth, admin: total - auth },
  };
}

/** `audit.prune`: delete events older than `days` and record who did it. */
export async function pruneAuditLogged(
  days: number,
  actorEmail: string | null,
  meta?: RequestMeta,
  note?: AuditNote,
): Promise<{ deleted: number; days: number }> {
  const deleted = await pruneAudit(days);
  await recordAudit(note, {
    action: AUDIT_ACTIONS.auditPruned,
    actorEmail,
    target: "audit_log",
    detail: `Removed ${deleted} events older than ${days} days`,
    meta,
  });
  return { deleted, days };
}
