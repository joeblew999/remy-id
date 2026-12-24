// The slice of D1 the CLI's raw SQL uses: `void db execute --json` behind it (cli/core-secrets.ts),
// and Miniflare's real D1 in tests. The Worker itself never uses this: its queries go through Void's
// `db` (void/db) with tables from @schema / @auth-schema (plans/typed-data.md).

/** One column value as D1 returns it (SQLite NULL, INTEGER/REAL, TEXT or BLOB). */
export type D1Value = null | number | string | ArrayBuffer;

/** A row before it is read as a named row type; callers pass theirs to `first<Row>()` / `all<Row>()`. */
export type D1Row = Record<string, D1Value>;

export interface D1PreparedResult<T = D1Row> {
  results?: Array<T>;
}

/**
 * The slice of Cloudflare's D1Database the CLI uses; `void db execute` and the real binding both
 * satisfy it. `run()` resolves to D1's result object, which remy-id never reads.
 */
export interface D1DatabaseLike {
  prepare(query: string): {
    bind(...values: Array<unknown>): {
      first<T = D1Row>(): Promise<T | null>;
      all<T = D1Row>(): Promise<D1PreparedResult<T>>;
      run(): Promise<object>;
    };
    all<T = D1Row>(): Promise<D1PreparedResult<T>>;
  };
}
