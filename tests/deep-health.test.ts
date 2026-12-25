// /health?deep=1's checks (src/lib/deep-health.ts) on Void's local D1: each part's status and time,
// what turns one to warn or fail, and that no id or secret leaves. The route itself (plain /health
// unchanged, the 503, the per-IP limit) is tests/deep-health-http.test.ts.
import { describe, expect, it } from "vite-plus/test";
import { INSTALLED_RELEASE_KEY, readDeepHealth } from "../src/lib/deep-health";
import { DEEP_CHECK_IDS, DeepHealthSchema, deepChecksComplete } from "../src/lib/deep-health-spec";
import type { DeepCheck, DeepCheckId, DeepHealth } from "../src/lib/deep-health-spec";
import { REMY_ID_VERSION } from "../src/lib/version";
import { exec, setupTestEnv } from "./_env";
import { FakeQueue, bindQueue } from "./_fake-queue";

const fx = setupTestEnv();
const DAY = 24 * 60 * 60 * 1000;
const KEY_ID = "jwks-row-id-that-must-not-leave";

function byId(report: DeepHealth): Record<DeepCheckId, DeepCheck> {
  const one = (id: DeepCheckId): DeepCheck => {
    const check = report.checks.find((c) => c.id === id);
    if (!check) {
      throw new Error(`no ${id} check`);
    }
    return check;
  };
  return {
    database: one("database"),
    kv: one("kv"),
    email: one("email"),
    queues: one("queues"),
    "signing-keys": one("signing-keys"),
    release: one("release"),
  };
}

async function addKey(createdAt: number, expiresAt: number | null) {
  await exec(
    fx.db,
    "INSERT INTO jwks (id, publicKey, privateKey, createdAt, expiresAt, alg, crv) VALUES (?, 'public-key-material', 'private-key-material', ?, ?, 'EdDSA', 'Ed25519')",
    KEY_ID,
    createdAt,
    expiresAt,
  );
}

async function recordRelease(version: string) {
  await exec(
    fx.db,
    "INSERT INTO runtime_setting (key, value, updatedAt, updatedBy) VALUES (?, ?, 0, 'test')",
    INSTALLED_RELEASE_KEY,
    JSON.stringify({ version, commit: "abc1234" }),
  );
}

describe("/health?deep=1's checks", () => {
  it("checks every part, in order, each with a time; a fresh local Remy ID only warns", async () => {
    const report = await readDeepHealth({ local: true });
    expect(DeepHealthSchema.parse(report)).toEqual(report);
    expect(deepChecksComplete(report.checks)).toBe(true);
    expect(report.checks.map((c) => c.id)).toEqual([...DEEP_CHECK_IDS]);
    expect(report.checks.every((c) => Number.isInteger(c.ms) && c.ms >= 0)).toBe(true);
    const checks = byId(report);
    expect(checks.database).toMatchObject({ status: "ok" });
    expect(checks.kv).toMatchObject({ status: "ok" });
    // createTestEnv() has no Email Sending binding and no queue producers.
    expect(checks.email).toMatchObject({ status: "warn" });
    expect(checks.queues).toMatchObject({ status: "warn" });
    expect(checks.queues.detail).toContain("notices");
    expect(checks["signing-keys"]).toMatchObject({ status: "warn" });
    expect(checks.release).toMatchObject({ status: "ok" });
    expect(checks.release.detail).toContain("no release recorded");
    expect(report).toMatchObject({ ok: true, service: "remy-id", version: REMY_ID_VERSION });
  });

  it("fails a deployed Worker without Email Sending, and passes one that has it", async () => {
    const missing = await readDeepHealth({ local: false });
    expect(missing.ok).toBe(false);
    expect(byId(missing).email).toMatchObject({
      status: "fail",
      detail: "No Email Sending binding: sign-in codes can't be sent",
    });
    // The sender is never asked for: Void keeps its var from app code (the build sets it).
    const sending = await readDeepHealth({
      local: false,
      env: { ...fx.env, SEND_EMAIL: { send: async () => undefined } },
    });
    expect(byId(sending).email.status).toBe("ok");
  });

  it("passes the queues once all three are bound", async () => {
    const undo = ["QUEUE_NOTICES", "QUEUE_SIGN_IN_CODES", "QUEUE_PROVIDER_REVOCATIONS"].map(
      (binding) => bindQueue(fx, binding, new FakeQueue()),
    );
    try {
      expect(byId(await readDeepHealth({ local: true })).queues).toMatchObject({
        status: "ok",
        detail: "3 queues bound",
      });
    } finally {
      undo.forEach((u) => u());
    }
  });

  it("passes signing keys while one signs, fails when none does, and never names a key", async () => {
    const now = Date.now();
    await addKey(now - DAY, now + 30 * DAY);
    const signing = await readDeepHealth({ local: true, now });
    expect(byId(signing)["signing-keys"]).toMatchObject({
      status: "ok",
      detail: "A key signs now (1 kept)",
    });
    const text = JSON.stringify(signing);
    expect(text).not.toContain(KEY_ID);
    expect(text).not.toContain("key-material");

    const expired = await readDeepHealth({ local: true, now: now + 31 * DAY });
    expect(byId(expired)["signing-keys"].status).toBe("fail");
    expect(expired.ok).toBe(false);
  });

  it("compares the installed release with the one running", async () => {
    await recordRelease(REMY_ID_VERSION);
    expect(byId(await readDeepHealth({ local: true })).release).toMatchObject({
      status: "ok",
      detail: `Runs ${REMY_ID_VERSION}, the installed release`,
    });
    await exec(
      fx.db,
      "UPDATE runtime_setting SET value = ? WHERE key = ?",
      JSON.stringify({ version: "0.0.1", commit: null }),
      INSTALLED_RELEASE_KEY,
    );
    expect(byId(await readDeepHealth({ local: true })).release).toMatchObject({
      status: "warn",
      detail: `Runs ${REMY_ID_VERSION}, but the database records 0.0.1: finish the update`,
    });
  });
});
