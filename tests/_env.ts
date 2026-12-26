// The test foundation (plans/typed-data.md): Void's createTestEnv(), a real local D1 with every
// migration in src/db/migrations, restored before each test. Each test body runs inside `t.run()`
// (one request scope), so it calls procedures and domain code that use `void/db` directly.
//
// `fx.run(fn)` gives `fn` its own request scope, as /api/rpc gives each call: use it when the call
// hands work to `waitUntil` and the test asserts that work (a scope ends only once its `waitUntil`
// work is done; the test's own scope ends after the test), and in `beforeAll`, which runs outside
// any scope. The auth harness already runs each HTTP request in its own scope.
//
//   const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
//   it("…", async () => {
//     await call(router.clients.list, {}, { context: asSignedCli(fx.env) });
//     expect(await rows(fx.db, "SELECT action FROM audit_log")).toEqual([…]);
//   });
//
// Test-side SQL (fixtures and assertions: rows/row/exec) is fine here; src/ never names a column in
// a string.
import { afterAll, aroundEach, beforeAll, beforeEach } from "vite-plus/test";
import { createTestEnv } from "void/testing";
import type { TestEnv } from "void/testing";
import type { D1DatabaseLike, D1Row } from "../cli/cloudflare/d1";
import { DEFAULT_TARGET } from "../server/lib/setup/deploy-targets";

/** BETTER_AUTH_SECRET in every test env: long enough for Better Auth, never a real one. */
export const TEST_SECRET = "remy-id-test-secret-0123456789abcdefghijklmnopqrst";

/**
 * void.config.ts's `email.from` (production's `sender`). `vp dev` hands it to sendEmail as
 * __VOID_EMAIL_FROM; Void 1.20's createTestEnv() does not, so without it every send fails with
 * INVALID_FROM before void/email/testing can capture it.
 */
const EMAIL_FROM = DEFAULT_TARGET.sender;

/** Env values a test sets (secrets and vars are strings in a Worker too). */
export type TestVars = Readonly<Record<string, string>>;

/** The Worker env procedures and src/auth.ts read: the local D1 binding plus the vars. */
export interface TestWorkerEnv {
  readonly DB: D1Database;
  readonly BETTER_AUTH_SECRET?: string;
  readonly [name: string]: string | D1Database | undefined;
}

export interface Fixture {
  /** Void's test env: `t.run`, `t.reset`, `t.env`. */
  readonly t: TestEnv;
  readonly env: TestWorkerEnv;
  /** The local D1 binding. */
  readonly db: D1Database;
  /** Runs `fn` in its own request scope (needed for `void/db`, `waitUntil`, `getBookmark`). */
  readonly run: <T>(fn: () => T | Promise<T>) => Promise<T>;
}

function isD1(value: unknown): value is D1Database {
  return (
    typeof value === "object" &&
    value !== null &&
    "prepare" in value &&
    typeof value.prepare === "function" &&
    "batch" in value &&
    typeof value.batch === "function"
  );
}

/**
 * One local Remy ID for the test file: created once, D1 restored before each test, disposed at the
 * end. Call it at the top level of the file. `vars` become env values (ADMIN_EMAILS, Apple settings…);
 * a test that needs other values spreads `fx.env` into its own object.
 */
export function setupTestEnv(vars: TestVars = {}): Fixture {
  let t: TestEnv | null = null;
  const need = (): TestEnv => {
    if (!t) {
      throw new Error(
        "setupTestEnv: the test env is not ready (call it at the top level of the file)",
      );
    }
    return t;
  };
  beforeAll(async () => {
    t = await createTestEnv({
      vars: { BETTER_AUTH_SECRET: TEST_SECRET, __VOID_EMAIL_FROM: EMAIL_FROM, ...vars },
    });
  }, 120_000);
  beforeEach(async () => {
    await need().reset();
  });
  aroundEach(async (runTest) => {
    await need().run(runTest);
  });
  afterAll(async () => {
    await t?.dispose();
  });
  return {
    get t() {
      return need();
    },
    get env(): TestWorkerEnv {
      const env = need().env;
      const db = env.DB;
      if (!isD1(db)) {
        throw new Error("setupTestEnv: the test env has no DB binding (void.config.ts database)");
      }
      return { BETTER_AUTH_SECRET: TEST_SECRET, __VOID_EMAIL_FROM: EMAIL_FROM, ...vars, DB: db };
    },
    get db(): D1Database {
      return this.env.DB;
    },
    run: (fn) => need().run(fn),
  };
}

/** Every row of a test-side query. */
export async function rows<T = D1Row>(
  db: D1DatabaseLike,
  query: string,
  ...values: Array<unknown>
): Promise<Array<T>> {
  return (
    (
      await db
        .prepare(query)
        .bind(...values)
        .all<T>()
    ).results ?? []
  );
}

/** The first row of a test-side query, or null. */
export function row<T = D1Row>(
  db: D1DatabaseLike,
  query: string,
  ...values: Array<unknown>
): Promise<T | null> {
  return db
    .prepare(query)
    .bind(...values)
    .first<T>();
}

/** A test-side statement that returns nothing (fixtures). */
export async function exec(
  db: D1DatabaseLike,
  query: string,
  ...values: Array<unknown>
): Promise<void> {
  await db
    .prepare(query)
    .bind(...values)
    .run();
}
