// The 1M-row harness's database (`bun run scale:seed` / `bun run scale:measure`, cli/scale.ts): a
// local D1 (Miniflare, the same SQLite Durable Object `vp dev` runs) persisted in a throwaway
// directory, never `.void/` (the dev database people use), never a remote one. Plus a recording
// wrapper, so every statement Better Auth, the oRPC procedures and the domain code send is kept with
// its bound values and D1's own timing, and can be EXPLAINed afterwards.
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const ROOT = resolve(import.meta.dirname, "../..");

/** Refuses a directory inside the project's own local state (`.void/`, `.wrangler/`). */
export function assertThrowawayDir(dir: string): string {
  const abs = resolve(dir);
  for (const forbidden of [".void", ".wrangler", ".cloudflare"]) {
    const root = resolve(ROOT, forbidden);
    if (abs === root || abs.startsWith(root + sep)) {
      throw new Error(`scale: ${abs} is the app's own local state; pick a throwaway --dir`);
    }
  }
  return abs;
}

export interface ScaleD1 {
  readonly db: D1Database;
  readonly dir: string;
  dispose(): Promise<void>;
}

/** The persisted scale database in `dir` (created on first use). */
export async function openScaleD1(dir: string): Promise<ScaleD1> {
  const persist = assertThrowawayDir(dir);
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      script: "export default {}",
      compatibilityDate: "2026-03-24",
      d1Databases: { DB: "remy-id-scale" },
    }),
    // Miniflare 5's persistence root: D1 lands in <dir>/d1/.
    resourcePersistencePath: persist,
  });
  const db = await mf.getD1Database("DB");
  return { db, dir: persist, dispose: () => mf.dispose() };
}

export function scaleDirExists(dir: string): boolean {
  return existsSync(resolve(dir));
}

/** One statement as it reached D1. */
export interface Recorded {
  sql: string;
  params: Array<unknown>;
  /** D1's meta when the call returned one (run/all/batch); raw()/first() return none. */
  durationMs: number | null;
  rowsRead: number | null;
  rowsWritten: number | null;
}

interface D1Meta {
  duration?: number;
  rows_read?: number;
  rows_written?: number;
}

function metaOf(result: unknown): D1Meta | null {
  if (typeof result !== "object" || result === null || !("meta" in result)) {
    return null;
  }
  const meta: unknown = result.meta;
  return typeof meta === "object" && meta !== null ? meta : null;
}

function record(log: Array<Recorded>, sql: string, params: Array<unknown>, result: unknown): void {
  const meta = metaOf(result);
  log.push({
    sql,
    params,
    durationMs: meta?.duration ?? null,
    rowsRead: meta?.rows_read ?? null,
    rowsWritten: meta?.rows_written ?? null,
  });
}

/** What a recorded statement is underneath: D1's own statement, its SQL and bound values. */
const origin = new WeakMap<
  object,
  { statement: D1PreparedStatement; sql: string; params: Array<unknown> }
>();

/** `inner` as seen through the recorder: bind() keeps recording, every run is logged. */
function recordStatement(
  log: Array<Recorded>,
  inner: D1PreparedStatement,
  sql: string,
  params: Array<unknown>,
): D1PreparedStatement {
  const logged = async <T>(out: Promise<T>, withMeta: boolean): Promise<T> => {
    const value = await out;
    record(log, sql, params, withMeta ? value : null);
    return value;
  };
  const proxy = new Proxy(inner, {
    get(target, prop) {
      switch (prop) {
        case "bind":
          return (...values: Array<unknown>) =>
            recordStatement(log, target.bind(...values), sql, values);
        case "all":
          return () => logged(target.all(), true);
        case "run":
          return () => logged(target.run(), true);
        case "first":
          return (column?: string) =>
            logged(column === undefined ? target.first() : target.first(column), false);
        case "raw":
          return (options?: { columnNames?: boolean }) =>
            logged(
              options?.columnNames === true ? target.raw({ columnNames: true }) : target.raw(),
              false,
            );
        default:
          return undefined;
      }
    },
  });
  origin.set(proxy, { statement: inner, sql, params });
  return proxy;
}

/** prepare() and batch() of a database or a session, recorded. */
function recordBatcher<B extends D1Database | D1DatabaseSession>(
  log: Array<Recorded>,
  inner: B,
): B {
  return new Proxy(inner, {
    get(target, prop) {
      switch (prop) {
        case "prepare":
          return (sql: string) => recordStatement(log, target.prepare(sql), sql, []);
        case "batch":
          return async (statements: Array<D1PreparedStatement>) => {
            const parts = statements.map(
              (statement) => origin.get(statement) ?? { statement, sql: "?", params: [] },
            );
            const results = await target.batch(parts.map((part) => part.statement));
            parts.forEach((part, i) => record(log, part.sql, part.params, results[i]));
            return results;
          };
        case "withSession":
          return "withSession" in target
            ? (constraint?: string) => recordBatcher(log, target.withSession(constraint))
            : undefined;
        case "exec":
          return "exec" in target ? (query: string) => target.exec(query) : undefined;
        case "getBookmark":
          return "getBookmark" in target ? () => target.getBookmark() : undefined;
        default:
          return undefined;
      }
    },
  });
}

/** `db`, recording every statement into `log` (sessions too: Void's primary-first reads). */
export function recordingD1(db: D1Database, log: Array<Recorded>): D1Database {
  return recordBatcher(log, db);
}
