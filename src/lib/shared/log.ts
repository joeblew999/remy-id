// Remy ID's structured logs: one JSON line per event worth finding later, through Void's logger
// (`void/log`, one `{"msg": …}` line per call) into Cloudflare Workers Logs. Staff read them with
// `bun run logs` (cli/logs.ts, the SQL API) or the dashboard; plans/observability.md says how.
//
// Written at the doors only, never on a hot path: the audit door (src/app/rpc.ts, one line per
// staff or account change), logAudit (src/lib/audit.ts: sign-ins, code sends, gates, Apple's
// notices; one line per audit row it writes) and the crons (logJob, one line per run). Token,
// userinfo, JWKS and session reads write no audit row and log nothing here: their rates and
// latency are counts in Analytics Engine (src/lib/metrics.ts) and Cloudflare's own Workers metrics.
//
// No personal data: no email address, name, IP, user agent, token, user or session id. The fields
// are a closed set; each string is a short label (else "other"), and an error's message and stack
// have addresses blanked. Cloudflare adds the request's rayId and requestId columns to every line
// itself. To follow one event to the person, use its `auditId`: the audit_log row, which only staff
// can read (/admin/audit).
import { logger } from "void/log";

/** ok: done. failed: the caller's mistake or a lost race. refused: a gate said no. error: a bug or an outage. */
export type LogOutcome = "ok" | "failed" | "refused" | "error";

/** What a cron run reports: counts, flags, short labels. */
export type JobCounts = Record<string, number | boolean | string | null>;

export interface LogFields {
  outcome: LogOutcome;
  /** The oRPC procedure path ("clients.update"). */
  procedure?: string | null;
  durationMs?: number | null;
  /** A short code: an oRPC error code, an OAuth error, Better Auth's code. */
  code?: string | null;
  /** The audit_log row the event wrote. */
  auditId?: string | null;
  /** The sign-in method: email-otp, google, apple. */
  method?: string | null;
  /** What a cron run did. */
  counts?: JobCounts | null;
  /** An unexpected error: logged scrubbed (errorOf). */
  error?: unknown;
}

const LABEL = /^[A-Za-z0-9._:/-]{1,64}$/;
const EMAIL = /[^\s"'<>(),;:@]+@[^\s"'<>(),;:@]+/g;
const MESSAGE_MAX = 300;
const STACK_MAX = 2000;

/** A label as logged: itself when it looks like one (no `@`, no spaces, short), else "other". */
export function logLabel(value: string): string {
  return LABEL.test(value) && !value.includes("@") ? value : "other";
}

/** Drizzle's "Failed query: …\nparams: …" carries the row's values (addresses, IPs): never logged. */
const QUERY_PARAMS = /\nparams: [^\n]*/g;

function scrub(text: string, max: number): string {
  return text
    .replaceAll(QUERY_PARAMS, "\nparams: [hidden]")
    .replaceAll(EMAIL, "[email]")
    .slice(0, max);
}

/** One line's fields, as logged (the line's `msg` is the event). */
export interface LogPayload {
  outcome: LogOutcome;
  procedure?: string;
  code?: string;
  auditId?: string;
  method?: string;
  durationMs?: number;
  counts?: JobCounts;
  error?: LoggedError;
}

interface LoggedError {
  name: string;
  message: string;
  stack?: string;
  cause?: { name: string; message: string };
}

/**
 * An error as logged: name, message, stack and its cause's name and message, scrubbed. Never its
 * other own fields (Void's logger would spread them, and Drizzle's `params` is the row's values).
 */
function errorOf(error: unknown): LoggedError {
  if (!(error instanceof Error)) {
    return { name: "thrown", message: scrub(String(error), MESSAGE_MAX) };
  }
  const cause: unknown = error.cause;
  return {
    name: logLabel(error.name),
    message: scrub(error.message, MESSAGE_MAX),
    ...(error.stack ? { stack: scrub(error.stack, STACK_MAX) } : null),
    ...(cause instanceof Error
      ? { cause: { name: logLabel(cause.name), message: scrub(cause.message, MESSAGE_MAX) } }
      : null),
  };
}

function countsOf(counts: JobCounts): Record<string, number | boolean | string | null> {
  const out: Record<string, number | boolean | string | null> = {};
  for (const [key, value] of Object.entries(counts)) {
    if (!LABEL.test(key)) {
      continue;
    }
    out[key] =
      typeof value === "string"
        ? logLabel(value)
        : typeof value === "number" && !Number.isFinite(value)
          ? null
          : value;
  }
  return out;
}

/**
 * The JSON fields of one event: only the fields given, each made safe. Exported for
 * tests/log.test.ts.
 */
export function logPayload(fields: LogFields): LogPayload {
  const payload: LogPayload = { outcome: fields.outcome };
  for (const key of ["procedure", "code", "auditId", "method"] as const) {
    const value = fields[key];
    if (value) {
      payload[key] = logLabel(value);
    }
  }
  if (typeof fields.durationMs === "number" && Number.isFinite(fields.durationMs)) {
    payload.durationMs = Math.max(0, Math.round(fields.durationMs));
  }
  if (fields.counts) {
    payload.counts = countsOf(fields.counts);
  }
  if (fields.error !== undefined) {
    payload.error = errorOf(fields.error);
  }
  return payload;
}

/**
 * Logs one event: `event` is a dotted name ("auth.sign_in_failed", "rpc.change", "cron.cleanup"),
 * the line's `msg`. error → console.error, failed and refused → warn, ok → info. Never throws.
 */
export function logEvent(event: string, fields: LogFields): void {
  try {
    // A copy as a plain object literal: Void's logger takes a dictionary.
    const payload = { ...logPayload(fields) };
    const name = logLabel(event);
    if (fields.outcome === "error") {
      logger.error(name, payload);
    } else if (fields.outcome === "ok") {
      logger.info(name, payload);
    } else {
      logger.warn(name, payload);
    }
  } catch {
    // A log line must never fail the request or the job.
  }
}

/**
 * Runs one cron job and logs `cron.<job>` once per run: its outcome, time and the counts it returns.
 * A run that throws is logged as an error and the throw goes on, so Void still reports it failed.
 * Global middleware doesn't run for jobs (Void's guide/jobs.md), so this is their timing.
 */
export async function logJob(job: string, run: () => Promise<JobCounts | void>): Promise<void> {
  const started = Date.now();
  try {
    const counts = await run();
    logEvent(`cron.${job}`, {
      outcome: "ok",
      durationMs: Date.now() - started,
      ...(counts ? { counts } : null),
    });
  } catch (error) {
    logEvent(`cron.${job}`, { outcome: "error", durationMs: Date.now() - started, error });
    throw error;
  }
}
