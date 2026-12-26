// Reads Remy ID's logs from Cloudflare Workers Logs (the lines src/lib/log.ts writes, plus Void's
// and Better Auth's own), through Cloudflare's SQL API (logs.workersLogs). Logs are kept 7 days.
//
//   bun run logs                                      the last hour, newest first
//   bun run logs -- --since 1d --event auth.sign_in_failed
//   bun run logs -- --event 'cron.*' --since 2d       a trailing * matches a prefix
//   bun run logs -- --level error --since 6h
//   bun run logs -- --outcome failed --procedure clients.update
//   bun run logs -- --counts --since 1d               how many of each event
//   bun run logs -- --target staging                  staging's Worker (the target runner, cli/target.ts)
//   bun run logs -- --json                            rows as JSON, for jq
//   bun run logs -- --all                             also Cloudflare's invocation logs (IPs, URLs)
//
// Token: CLOUDFLARE_OBSERVABILITY_TOKEN (read-only: Account · Observability · Read, see
// plans/observability.md) when NodeWarden has it, else CLOUDFLARE_API_TOKEN; with
// CLOUDFLARE_ACCOUNT_ID, all through fnox (package.json). The token is never printed.
// Live tail instead (every line as it happens, no history): bun run logs:tail.
import { parseArgs } from "node:util";
import { cliTarget, humanOutputToStderr, say, stop } from "./lib/_lib";
import { answerHelpOrVersion } from "./lib/remy-id-commands";

if (answerHelpOrVersion("logs", process.argv.slice(2))) {
  process.exit(0);
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    since: { type: "string", default: "1h" },
    event: { type: "string" },
    level: { type: "string" },
    outcome: { type: "string" },
    procedure: { type: "string" },
    limit: { type: "string", default: "100" },
    counts: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  },
});

/** Workers Logs keeps 7 days. */
const MAX_SINCE_MS = 7 * 24 * 60 * 60 * 1000;
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

function sinceMs(raw: string): number {
  const match = /^(\d+)([mhd])$/.exec(raw.trim());
  const unit = match ? UNIT_MS[match[2] ?? ""] : undefined;
  if (!match || unit === undefined) {
    stop(`--since takes a number and m, h or d (30m, 6h, 2d), not ${JSON.stringify(raw)}.`);
  }
  return Math.min(Number(match[1]) * unit, MAX_SINCE_MS);
}

function limitOf(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000) {
    stop(`--limit takes 1 to 1000, not ${JSON.stringify(raw)}.`);
  }
  return n;
}

if (values.json) {
  humanOutputToStderr();
}
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
const ownToken = process.env.CLOUDFLARE_OBSERVABILITY_TOKEN?.trim();
const token = ownToken || process.env.CLOUDFLARE_API_TOKEN?.trim();
if (!accountId || !token) {
  stop(
    "CLOUDFLARE_ACCOUNT_ID and a token (CLOUDFLARE_OBSERVABILITY_TOKEN or CLOUDFLARE_API_TOKEN) " +
      "come from the vault: run this as `bun run logs`, which goes through the target runner.",
  );
}
// The target's Worker (production, or `-- --target staging`): the one way to pick it.
const worker = cliTarget().worker;
const end = new Date();
const start = new Date(end.getTime() - sinceMs(values.since));

// The query, with every value a parameter (never pasted into the SQL).
// Console lines only (logType cf-worker) unless --all: invocation logs carry IPs and full URLs.
const where = values.all
  ? ["scriptName = $worker"]
  : ["scriptName = $worker", "logType = 'cf-worker'"];
const params: Record<string, string> = { worker };
if (values.event) {
  const prefix = values.event.endsWith("*");
  where.push(prefix ? "message LIKE $event" : "message = $event");
  params.event = prefix ? `${values.event.slice(0, -1).replaceAll("%", "")}%` : values.event;
}
if (values.level) {
  where.push("level = $level");
  params.level = values.level;
}
for (const key of ["outcome", "procedure"] as const) {
  const value = values[key];
  if (value) {
    where.push(`attributes['${key}'] = $${key}`);
    params[key] = value;
  }
}
const limit = limitOf(values.limit);
const query = values.counts
  ? `SELECT message, level, COUNT(*) AS n FROM logs.workersLogs WHERE ${where.join(" AND ")} ` +
    `GROUP BY message, level ORDER BY n DESC LIMIT ${limit}`
  : `SELECT timestamp, level, message, rayId, attributes FROM logs.workersLogs ` +
    `WHERE ${where.join(" AND ")} ORDER BY timestamp DESC LIMIT ${limit}`;

say(
  `${worker}, ${start.toISOString()} → now (${ownToken ? "CLOUDFLARE_OBSERVABILITY_TOKEN" : "CLOUDFLARE_API_TOKEN"})`,
);
const response = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/analytics/sql`,
  {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      query,
      params,
      time_range: { start: start.toISOString(), end: end.toISOString() },
    }),
  },
);
const body: unknown = await response.json().catch(() => null);
if (!response.ok) {
  stop(
    `Cloudflare refused the query (HTTP ${response.status}): ${errorsOf(body)}${hintOf(response.status)}`,
  );
}
const rows = rowsOf(body);
if (values.json) {
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  process.exit(0);
}
if (rows.length === 0) {
  say("No lines.");
}
for (const row of rows) {
  say(values.counts ? countLine(row) : logLine(row));
}

/** Cloudflare's error messages (never the request, so never the token). */
function errorsOf(value: unknown): string {
  if (
    typeof value === "object" &&
    value !== null &&
    "errors" in value &&
    Array.isArray(value.errors)
  ) {
    const messages = value.errors.map((e: unknown) =>
      typeof e === "object" && e !== null && "message" in e ? String(e.message) : String(e),
    );
    if (messages.length > 0) {
      return messages.join("; ");
    }
  }
  return "no details";
}

function hintOf(status: number): string {
  if (status !== 401 && status !== 403) {
    return "";
  }
  return (
    "\nThe token can't read logs. Give it Account · Observability · Read (and Account Analytics · " +
    "Read if that is not enough) for this account; plans/observability.md has the steps."
  );
}

/** A row of the answer, as text (the SQL API answers JSON). */
interface LogRow {
  timestamp: string;
  level: string;
  message: string;
  rayId: string;
  n: string;
  /** The line's JSON fields but `msg`, sorted, as key=value. */
  fields: Array<string>;
}

function text(value: unknown): string {
  return typeof value === "string"
    ? value
    : value === null || value === undefined
      ? ""
      : JSON.stringify(value);
}

function rowOf(row: object): LogRow {
  const columns = new Map<string, unknown>(Object.entries(row));
  const attributes = columns.get("attributes");
  const entries =
    typeof attributes === "object" && attributes !== null ? Object.entries(attributes) : [];
  return {
    timestamp: text(columns.get("timestamp")),
    level: text(columns.get("level")),
    message: text(columns.get("message")),
    rayId: text(columns.get("rayId")),
    n: text(columns.get("n")),
    fields: entries
      .filter(([key]) => key !== "msg")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]: [string, unknown]) => `${key}=${text(value)}`),
  };
}

function rowsOf(value: unknown): Array<LogRow> {
  if (
    typeof value !== "object" ||
    value === null ||
    !("data" in value) ||
    !Array.isArray(value.data)
  ) {
    return [];
  }
  return value.data
    .filter((row: unknown): row is object => typeof row === "object" && row !== null)
    .map(rowOf);
}

function countLine(row: LogRow): string {
  return `${row.n.padStart(8)}  ${row.level.padEnd(5)}  ${row.message}`;
}

/** One line: time, level, the event (`msg`), then its fields as key=value, then the ray id. */
function logLine(row: LogRow): string {
  return [
    row.timestamp,
    (row.level || "log").padEnd(5),
    row.message.slice(0, 160),
    ...row.fields,
    ...(row.rayId ? [`ray=${row.rayId}`] : []),
  ].join("  ");
}
