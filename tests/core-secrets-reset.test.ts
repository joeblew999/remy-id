// The FULL core-secrets reset (`bun run setup secrets -- --remove`, then `bun run setup secrets`)
// makes a NEW BETTER_AUTH_SECRET. Better Auth's jwt plugin stores every private signing key
// encrypted with that secret (a new secret can't decrypt it, and every signature fails), so these
// tests run the real plugin (Void's Drizzle adapter and the production D1 schema, on Void's local
// D1) to prove that expiring the keys first lets the new secret sign while old tokens still verify,
// plus the SQL text the CLI sends through `void db execute` while the Worker is down.
import { readFileSync } from "node:fs";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt } from "better-auth/plugins";
import { base64url } from "jose";
import { createDb } from "void/db";
import { describe, expect, it } from "vite-plus/test";
import { adapterSchema } from "../.void/better-auth-schema";
import {
  NEW_SECRET_EFFECTS,
  authSecretStep,
  expireKeysForNewSecret,
  firstStatementRows,
  inlineSql,
  sqlLiteral,
} from "../cli/core-secrets-plan";
import type { D1DatabaseLike } from "../cli/d1";
import { JWKS_GRACE_DAYS, JWKS_GRACE_SECONDS, NEW_SECRET_KEYS_DETAIL } from "../src/lib/key-spec";
import { listKeys } from "../src/lib/keys";
import { setupItem } from "../src/lib/setup-checklist";
import { exec, row, rows, setupTestEnv } from "./_env";

const SECRET_A = "secret-A-0123456789abcdefghijklmnopqrstuvwxyz";
const SECRET_B = "secret-B-0123456789abcdefghijklmnopqrstuvwxyz";
const HOUR = 60 * 60 * 1000;

const fx = setupTestEnv();

/**
 * Better Auth exactly as the Worker builds it for signing keys: Void's Drizzle adapter with Void's
 * generated schema (dates as integer milliseconds, like D1) and remy-id's jwt options, over the
 * file's local D1.
 */
function authWith(secret: string) {
  return betterAuth({
    secret,
    baseURL: "http://localhost:5199",
    database: drizzleAdapter(createDb(fx.db), { provider: "sqlite", schema: adapterSchema }),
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
  // jose's base64url, not Buffer: the tests program sees @cloudflare/workers-types (Buffer: any).
  const header: unknown = JSON.parse(
    new TextDecoder().decode(base64url.decode(token.split(".")[0])),
  );
  return typeof header === "object" && header !== null && "kid" in header ? String(header.kid) : "";
}

async function publishedKids(auth: Auth): Promise<Array<string>> {
  const { keys } = await auth.api.getJwks();
  return keys.map((key) => String(key.kid));
}

describe("a new BETTER_AUTH_SECRET and the jwt plugin's signing keys (real Better Auth)", () => {
  it("signs again with a fresh key once expireKeysForNewSecret ran; old tokens still verify", async () => {
    const tokenA = await sign(authWith(SECRET_A), "user-1");

    const expired = await expireKeysForNewSecret(fx.db, "cli/setup-secrets");
    expect(expired).toEqual([kidOf(tokenA)]);

    const authB = authWith(SECRET_B);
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
});

function insertKey(id: string, createdAt: number, expiresAt: number | null) {
  return exec(
    fx.db,
    "INSERT INTO jwks (id, publicKey, privateKey, createdAt, expiresAt, alg, crv) VALUES (?, '{}', '\"x\"', ?, ?, 'EdDSA', 'Ed25519')",
    id,
    createdAt,
    expiresAt,
  );
}

/** Three keys: one active, one retiring (25 h left), one expired an hour ago. */
async function seedKeys(now: number) {
  await insertKey("k-active", now - 3 * HOUR, null);
  await insertKey("k-retiring", now - 2 * HOUR, now + 25 * HOUR);
  await insertKey("k-expired", now - 4 * HOUR, now - HOUR);
}

describe("expireKeysForNewSecret (the SQL that runs on D1)", () => {
  it("expires every key that could still sign, keeps old expiries, and audits once", async () => {
    const db = fx.db;
    const now = Date.now();
    await seedKeys(now);

    const ids = await expireKeysForNewSecret(db, "cli/setup-secrets", now);
    expect([...ids].sort()).toEqual(["k-active", "k-retiring"]);
    expect(await rows(db, "SELECT id, expiresAt FROM jwks ORDER BY id")).toEqual([
      { id: "k-active", expiresAt: now },
      { id: "k-expired", expiresAt: now - HOUR },
      { id: "k-retiring", expiresAt: now },
    ]);
    // Nothing is deleted, and nothing is left signing until Better Auth mints the new key.
    expect((await listKeys()).keys.some((key) => key.signing)).toBe(false);

    const audit = await rows(db, "SELECT action, actorEmail, target, detail FROM audit_log");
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
    expect(await row(db, "SELECT COUNT(*) AS n FROM audit_log")).toEqual({ n: 1 });
  });

  it("runs unchanged as SQL text, the way the CLI sends it through void db execute", async () => {
    const now = Date.now();
    await seedKeys(now);
    // The CLI's voidD1 inlines the values; run that text directly (no bound parameters).
    const asText: D1DatabaseLike = {
      prepare(query: string) {
        const run = async (values: ReadonlyArray<unknown>) => ({
          results: await rows(fx.db, inlineSql(query, values)),
        });
        return {
          bind: (...values: Array<unknown>) => ({
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
            first: async <T>() => ((await run(values)).results[0] ?? null) as T | null,
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
            all: async <T>() => (await run(values)) as { results: Array<T> },
            run: () => run(values),
          }),
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test adapter, row shape is the caller's
          all: async <T>() => (await run([])) as { results: Array<T> },
        };
      },
    };
    expect([...(await expireKeysForNewSecret(asText, "cli/setup-secrets", now))].sort()).toEqual([
      "k-active",
      "k-retiring",
    ]);
    expect(await rows(fx.db, "SELECT action, actorEmail FROM audit_log")).toEqual([
      { action: "keys.retired", actorEmail: "cli/setup-secrets" },
    ]);
  });
});

describe("SQL text for void db execute", () => {
  it("writes literals SQLite reads back as the same values", async () => {
    expect(sqlLiteral(null)).toBe("NULL");
    expect(sqlLiteral(undefined)).toBe("NULL");
    expect(sqlLiteral(1_798_008_477_941)).toBe("1798008477941");
    expect(sqlLiteral(true)).toBe("1");
    expect(sqlLiteral("it's")).toBe("'it''s'");
    expect(() => sqlLiteral(Number.NaN)).toThrow();
    expect(() => sqlLiteral({})).toThrow();
    const tricky = "x'); DROP TABLE t; --?";
    expect(await row(fx.db, `SELECT ${sqlLiteral(tricky)} AS v`)).toEqual({ v: tricky });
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
});
