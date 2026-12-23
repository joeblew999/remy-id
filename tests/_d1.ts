// remy-id's production D1 schema (every migration in src/db/migrations, in order) on node:sqlite,
// behind the D1 API subset remy-id's own code uses (src/lib/admin.ts D1DatabaseLike), so domain
// code and oRPC procedures run against real tables in tests.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { D1DatabaseLike } from "../src/lib/admin";

const MIGRATIONS = new URL("../src/db/migrations/", import.meta.url);

export type SqlValue = null | number | bigint | string;
export type SqliteDatabase = DatabaseSync;

/** Every D1 migration's SQL, oldest first. */
function migrationSql(): Array<string> {
  return readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(new URL(name, MIGRATIONS), "utf8"));
}

/** A fresh in-memory database with the production schema (foreign keys on, like D1). */
export function freshSqlite(): SqliteDatabase {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const sql of migrationSql()) {
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) {
        sqlite.exec(statement);
      }
    }
  }
  return sqlite;
}

function toSqlValues(values: ReadonlyArray<unknown>): Array<SqlValue> {
  return values.map((v) => {
    if (v === null || typeof v === "number" || typeof v === "bigint" || typeof v === "string") {
      return v;
    }
    if (typeof v === "boolean") {
      return v ? 1 : 0;
    }
    throw new Error(`Unsupported bind value: ${String(v)}`);
  });
}

/** The subset of the D1 API remy-id uses (prepare/bind/first/all/run), over node:sqlite. */
export function d1(sqlite: SqliteDatabase): D1DatabaseLike {
  const bound = (query: string, raw: ReadonlyArray<unknown>) => {
    const values = toSqlValues(raw);
    return {
      async first<T>(): Promise<T | null> {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
        return (sqlite.prepare(query).get(...values) ?? null) as T | null;
      },
      async all<T>(): Promise<{ results: Array<T> }> {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
        return { results: sqlite.prepare(query).all(...values) as Array<T> };
      },
      async run(): Promise<{ changes: number | bigint }> {
        return sqlite.prepare(query).run(...values);
      },
    };
  };
  return {
    prepare(query: string) {
      return {
        bind: (...values: Array<unknown>) => bound(query, values),
        all: <T>() => bound(query, []).all<T>(),
      };
    },
  };
}

/** A fresh database and its D1 adapter. */
export function freshDb(): { sqlite: SqliteDatabase; db: D1DatabaseLike } {
  const sqlite = freshSqlite();
  return { sqlite, db: d1(sqlite) };
}
