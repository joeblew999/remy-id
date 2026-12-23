// The FULL core-secrets reset (`bun run setup secrets -- --remove`, then `bun run setup secrets`)
// makes a NEW BETTER_AUTH_SECRET. Better Auth's jwt plugin stores every private signing key
// encrypted with that secret, so these tests run the real plugin (Void's Drizzle adapter and the
// production D1 schema, over node:sqlite) to pin down what breaks and that expiring the keys first
// fixes it, plus the SQL text the CLI sends through `void db execute` while the Worker is down.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt } from "better-auth/plugins";
import type { AsyncRemoteCallback } from "drizzle-orm/sqlite-proxy";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { describe, expect, it } from "vite-plus/test";
import { adapterSchema } from "../.void/better-auth-schema";
import {
  NEW_SECRET_EFFECTS,
  authSecretStep,
  bulletLines,
  firstStatementRows,
  inlineSql,
  sqlLiteral,
} from "../cli/core-secrets-plan";
import type { D1DatabaseLike } from "../src/lib/admin";
import {
  JWKS_GRACE_DAYS,
  JWKS_GRACE_SECONDS,
  NEW_SECRET_KEYS_DETAIL,
  expireKeysForNewSecret,
  listKeys,
} from "../src/lib/keys";
import { setupItem } from "../src/lib/setup-checklist";

const SECRET_A = "secret-A-0123456789abcdefghijklmnopqrstuvwxyz";
const SECRET_B = "secret-B-0123456789abcdefghijklmnopqrstuvwxyz";
const HOUR = 60 * 60 * 1000;
const MIGRATIONS = new URL("../src/db/migrations/", import.meta.url);

type SqlValue = null | number | bigint | string;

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

/** Fresh in-memory database with the production schema (every D1 migration, in order). */
function freshSqlite(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    for (const statement of readFileSync(new URL(name, MIGRATIONS), "utf8").split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) {
        sqlite.exec(statement);
      }
    }
  }
  return sqlite;
}

/** The D1 API subset remy-id's own code uses (src/lib/*), over node:sqlite. */
function d1(sqlite: DatabaseSync): D1DatabaseLike {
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
      async run(): Promise<object> {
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

/**
 * Better Auth exactly as the Worker builds it for signing keys: Void's Drizzle adapter with Void's
 * generated schema (dates as integer milliseconds, like D1) and remy-id's jwt options.
 */
function authWith(secret: string, sqlite: DatabaseSync) {
  const callback: AsyncRemoteCallback = async (sql, params, method) => {
    const statement = sqlite.prepare(sql);
    const values = toSqlValues(params);
    if (method === "run") {
      statement.run(...values);
      return { rows: [] };
    }
    statement.setReturnArrays(true);
    if (method === "get") {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setReturnArrays(true): one row as an array
      return { rows: (statement.get(...values) ?? []) as Array<unknown> };
    }
    return { rows: statement.all(...values) };
  };
  return betterAuth({
    secret,
    baseURL: "http://localhost:5199",
    database: drizzleAdapter(drizzle(callback), { provider: "sqlite", schema: adapterSchema }),
    plugins: [jwt({ disableSettingJwtHeader: true, jwks: { gracePeriod: JWKS_GRACE_SECONDS } })],
    logger: { disabled: true },
  });
}

type Auth = ReturnType<typeof authWith>;

async function sign(auth: Auth, sub: string): Promise<string> {
  const { token } = await auth.api.signJWT({ body: { payload: { sub } } });
  return token;
}

function kidOf(token: string): string {
  const header: unknown = JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString());
  return typeof header === "object" && header !== null && "kid" in header ? String(header.kid) : "";
}

async function publishedKids(auth: Auth): Promise<Array<string>> {
  const { keys } = await auth.api.getJwks();
  return keys.map((key) => String(key.kid));
}

function keyRows(sqlite: DatabaseSync) {
  return sqlite.prepare("SELECT id, expiresAt FROM jwks ORDER BY createdAt").all();
}

describe("a new BETTER_AUTH_SECRET and the jwt plugin's signing keys (real Better Auth)", () => {
  it("can't sign with the old secret's key, and Better Auth does not replace it by itself", async () => {
    const sqlite = freshSqlite();
    const tokenA = await sign(authWith(SECRET_A, sqlite), "user-1");
    expect(kidOf(tokenA)).not.toBe("");

    const authB = authWith(SECRET_B, sqlite);
    await expect(sign(authB, "user-1")).rejects.toThrow(/Failed to decrypt private key/);
    await expect(sign(authB, "user-1")).rejects.toThrow(/Failed to decrypt private key/);
    // Still the one key, still live: every id_token, code exchange and refresh would answer 500.
    expect(keyRows(sqlite)).toEqual([{ id: kidOf(tokenA), expiresAt: null }]);
  });

  it("signs again with a fresh key once expireKeysForNewSecret ran; old tokens still verify", async () => {
    const sqlite = freshSqlite();
    const tokenA = await sign(authWith(SECRET_A, sqlite), "user-1");

    const expired = await expireKeysForNewSecret(d1(sqlite), "cli/setup-secrets");
    expect(expired).toEqual([kidOf(tokenA)]);

    const authB = authWith(SECRET_B, sqlite);
    const tokenB = await sign(authB, "user-1");
    expect(kidOf(tokenB)).not.toBe(kidOf(tokenA));
    // /jwks publishes both: apps verify tokens they already hold and the new ones.
    expect(await publishedKids(authB)).toEqual([kidOf(tokenA), kidOf(tokenB)]);
    const verifiedA = await authB.api.verifyJWT({ body: { token: tokenA } });
    const verifiedB = await authB.api.verifyJWT({ body: { token: tokenB } });
    expect(verifiedA.payload?.sub).toBe("user-1");
    expect(verifiedB.payload?.sub).toBe("user-1");
    // And the new key keeps signing under the new secret.
    expect(kidOf(await sign(authB, "user-2"))).toBe(kidOf(tokenB));
  });

  it("stops publishing an expired key only after the grace period", async () => {
    const sqlite = freshSqlite();
    const tokenA = await sign(authWith(SECRET_A, sqlite), "user-1");
    const now = Date.now();
    await expireKeysForNewSecret(d1(sqlite), null, now - (JWKS_GRACE_SECONDS * 1000 - HOUR));
    const authB = authWith(SECRET_B, sqlite);
    const tokenB = await sign(authB, "user-1");
    expect(await publishedKids(authB)).toEqual([kidOf(tokenA), kidOf(tokenB)]);

    sqlite
      .prepare("UPDATE jwks SET expiresAt = ? WHERE id = ?")
      .run(now - (JWKS_GRACE_SECONDS * 1000 + HOUR), kidOf(tokenA));
    expect(await publishedKids(authB)).toEqual([kidOf(tokenB)]);
  });

  it("needs nothing when the secret stays the same (the --keep-vault + --sync path)", async () => {
    const sqlite = freshSqlite();
    const first = await sign(authWith(SECRET_A, sqlite), "user-1");
    const again = await sign(authWith(SECRET_A, sqlite), "user-1");
    expect(kidOf(again)).toBe(kidOf(first));
  });
});

/** Three keys: one active, one retiring (25 h left), one expired an hour ago. */
function seedKeys(sqlite: DatabaseSync, now: number) {
  const insert = sqlite.prepare(
    "INSERT INTO jwks (id, publicKey, privateKey, createdAt, expiresAt, alg, crv) VALUES (?, '{}', '\"x\"', ?, ?, 'EdDSA', 'Ed25519')",
  );
  insert.run("k-active", now - 3 * HOUR, null);
  insert.run("k-retiring", now - 2 * HOUR, now + 25 * HOUR);
  insert.run("k-expired", now - 4 * HOUR, now - HOUR);
}

describe("expireKeysForNewSecret (the SQL that runs on D1)", () => {
  it("expires every key that could still sign, keeps old expiries, and audits once", async () => {
    const sqlite = freshSqlite();
    const db = d1(sqlite);
    const now = Date.now();
    seedKeys(sqlite, now);

    const ids = await expireKeysForNewSecret(db, "cli/setup-secrets", now);
    expect([...ids].sort()).toEqual(["k-active", "k-retiring"]);
    expect(sqlite.prepare("SELECT id, expiresAt FROM jwks ORDER BY id").all()).toEqual([
      { id: "k-active", expiresAt: now },
      { id: "k-expired", expiresAt: now - HOUR },
      { id: "k-retiring", expiresAt: now },
    ]);
    // Nothing is deleted, and nothing is left signing until Better Auth mints the new key.
    expect((await listKeys(db)).keys.some((key) => key.signing)).toBe(false);

    const audit = sqlite.prepare("SELECT action, actorEmail, target, detail FROM audit_log").all();
    expect(audit).toEqual([
      {
        action: "keys.retired",
        actorEmail: "cli/setup-secrets",
        target: "jwks",
        detail: `${NEW_SECRET_KEYS_DETAIL} (2)`,
      },
    ]);

    // Running it again (the pass after the new secret is live) changes and logs nothing.
    expect(await expireKeysForNewSecret(db, "cli/setup-secrets", now + 1)).toEqual([]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 1 });
  });

  it("runs unchanged as SQL text, the way the CLI sends it through void db execute", async () => {
    const sqlite = freshSqlite();
    const now = Date.now();
    seedKeys(sqlite, now);
    // The CLI's voidD1 inlines the values; run that text directly (no bound parameters).
    const asText: D1DatabaseLike = {
      prepare(query: string) {
        const exec = (values: ReadonlyArray<unknown>) => {
          const rows = sqlite.prepare(inlineSql(query, values)).all();
          return { results: rows };
        };
        return {
          bind: (...values: Array<unknown>) => ({
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
            first: async <T>() => (exec(values).results[0] ?? null) as T | null,
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
            all: async <T>() => exec(values) as { results: Array<T> },
            run: async () => exec(values),
          }),
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
          all: async <T>() => exec([]) as { results: Array<T> },
        };
      },
    };
    expect([...(await expireKeysForNewSecret(asText, "cli/setup-secrets", now))].sort()).toEqual([
      "k-active",
      "k-retiring",
    ]);
    expect(sqlite.prepare("SELECT action, actorEmail FROM audit_log").all()).toEqual([
      { action: "keys.retired", actorEmail: "cli/setup-secrets" },
    ]);
  });
});

describe("SQL text for void db execute", () => {
  it("writes literals SQLite reads back as the same values", () => {
    expect(sqlLiteral(null)).toBe("NULL");
    expect(sqlLiteral(undefined)).toBe("NULL");
    expect(sqlLiteral(1_798_008_477_941)).toBe("1798008477941");
    expect(sqlLiteral(true)).toBe("1");
    expect(sqlLiteral("it's")).toBe("'it''s'");
    expect(() => sqlLiteral(Number.NaN)).toThrow();
    expect(() => sqlLiteral({})).toThrow();
    const sqlite = new DatabaseSync(":memory:");
    const tricky = "x'); DROP TABLE t; --?";
    expect(sqlite.prepare(`SELECT ${sqlLiteral(tricky)} AS v`).get()).toEqual({ v: tricky });
  });

  it("fills each ? in order and refuses a count mismatch", () => {
    expect(inlineSql("UPDATE jwks SET expiresAt = ? WHERE expiresAt > ?", [5, 6])).toBe(
      "UPDATE jwks SET expiresAt = 5 WHERE expiresAt > 6",
    );
    // A ? inside a value is data, not a placeholder.
    expect(inlineSql("SELECT ?, ?", ["a?", "b"])).toBe("SELECT 'a?', 'b'");
    expect(() => inlineSql("SELECT ?, ?", [1])).toThrow(/More \?/);
    expect(() => inlineSql("SELECT ?", [1, 2])).toThrow(/Fewer \?/);
  });

  it("reads the first statement's rows from --json output", () => {
    const out = JSON.stringify([
      { results: [{ id: "k1" }], success: true, meta: {} },
      { results: [{ id: "other" }], success: true, meta: {} },
    ]);
    expect(firstStatementRows(out)).toEqual([{ id: "k1" }]);
    expect(firstStatementRows("[]")).toEqual([]);
  });
});

describe("when bun run setup secrets makes a new secret", () => {
  it("only when NodeWarden has none, and knows when it replaces one the Worker still uses", () => {
    expect(authSecretStep({ inVault: true, onWorker: true, forceSync: false })).toEqual({
      kind: "keep",
    });
    expect(authSecretStep({ inVault: true, onWorker: true, forceSync: true })).toEqual({
      kind: "sync",
    });
    // After `-- --remove --keep-vault`: the same secret goes back, keys keep working.
    expect(authSecretStep({ inVault: true, onWorker: false, forceSync: true })).toEqual({
      kind: "sync",
    });
    // After a full `-- --remove`: the Worker is down, nothing can make keys meanwhile.
    expect(authSecretStep({ inVault: false, onWorker: false, forceSync: false })).toEqual({
      kind: "new",
      replacesLive: false,
    });
    expect(authSecretStep({ inVault: false, onWorker: true, forceSync: true })).toEqual({
      kind: "new",
      replacesLive: true,
    });
  });

  it("expires the keys before the new secret is stored or pushed", () => {
    // Order matters: if D1 can't be reached, nothing may have changed yet.
    const source = readFileSync(new URL("../cli/setup-secrets.ts", import.meta.url), "utf8");
    const expire = source.indexOf("await expireProductionKeys();");
    expect(expire).toBeGreaterThan(0);
    expect(expire).toBeLessThan(source.indexOf("const secret = randomSecret();"));
    expect(expire).toBeLessThan(source.indexOf('await vaultSet("BETTER_AUTH_SECRET"'));
    expect(expire).toBeLessThan(source.indexOf('putSecret("BETTER_AUTH_SECRET", secret)'));
  });
});

describe("what the wizard tells people about a full reset", () => {
  const note = setupItem("core-secrets").removeNote;

  it("CLI, Web and MCP name the same consequences", () => {
    const cli = NEW_SECRET_EFFECTS.join(" ");
    for (const text of [note, cli]) {
      expect(text).toMatch(/signed out/);
      expect(text).toMatch(/signing key/);
      expect(text).toContain(`${JWKS_GRACE_DAYS} days`);
      expect(text).toMatch(/OAuth clients keep working/);
      expect(text).toMatch(/new client secret/);
    }
    expect(note).toContain("--keep-vault");
    expect(note).toContain("nothing else changes");
    expect(setupItem("core-secrets").restoreNote).toMatch(/expires every signing key/);
  });

  it("wraps CLI bullets without losing words", () => {
    for (const effect of NEW_SECRET_EFFECTS) {
      const lines = bulletLines(effect, "     ");
      expect(lines.every((line) => line.length <= 96)).toBe(true);
      expect(
        lines
          .map((line) => line.trim().replace(/^- /, ""))
          .join(" ")
          .replaceAll(/\s+/g, " "),
      ).toBe(effect);
    }
  });
});
