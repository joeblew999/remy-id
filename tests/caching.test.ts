// Remy ID's caches (server/lib/public-cache.ts in Workers KV, src/lib/request-memo.ts per request): a
// cached answer is only ever a public one, a write clears it, and a per-request memo never outlives
// its request. Void's local D1 and KV (createTestEnv), restored before each test.
//
// KV writes happen after the answer (waitUntil), so each read that should fill the cache runs in its
// own request scope (`fx.run`), which ends once that work is done.
import { describe, expect, it } from "vite-plus/test";
import { kv } from "void/kv";
import {
  readClientStaffOnly,
  readClientTestSignIn,
  setClientStaffOnly,
} from "../server/lib/admin/policy";
import { cachedDiscovery } from "../server/lib/shared/public-cache";
import { readPublicConfig } from "../server/lib/setup/public-config";
import { requestMemo } from "../server/lib/shared/request-memo";
import {
  EMAIL_OTP_SETTING_KEY,
  isEmailOtpEnabled,
  setEmailOtpEnabled,
} from "../server/lib/setup/settings";
import { exec, setupTestEnv } from "./_env";

const fx = setupTestEnv();
const ADMIN = "admin@remy-id.test";
const META = { ip: null, country: null, userAgent: null };
const ORIGIN = "https://remy-id.test";

/** Sets the email-codes switch in D1 directly, past the domain code (and so past its cache clear). */
async function switchInD1(value: "on" | "off"): Promise<void> {
  await exec(
    fx.db,
    "INSERT OR REPLACE INTO runtime_setting (key, value, updatedAt, updatedBy) VALUES (?, ?, ?, ?)",
    EMAIL_OTP_SETTING_KEY,
    value,
    Date.now(),
    "test",
  );
}

async function setPolicy(clientId: string, staffOnly: number, testSignIn: number): Promise<void> {
  await exec(
    fx.db,
    "INSERT OR REPLACE INTO client_policy (clientId, staffOnly, testSignIn, updatedAt) VALUES (?, ?, ?, ?)",
    clientId,
    staffOnly,
    testSignIn,
    Date.now(),
  );
}

describe("public config (KV)", () => {
  it("shows the cached email-codes switch while the gate reads D1 at once", async () => {
    expect((await fx.run(() => readPublicConfig({}))).emailOtpEnabled).toBe(true);
    await switchInD1("off");
    // The sign-in page's copy is the cached one; the endpoints' gate is not cached.
    expect((await fx.run(() => readPublicConfig({}))).emailOtpEnabled).toBe(true);
    expect(await fx.run(() => isEmailOtpEnabled())).toBe(false);
  });

  it("is cleared by setEmailOtpEnabled, both ways", async () => {
    expect((await fx.run(() => readPublicConfig({}))).emailOtpEnabled).toBe(true);
    await fx.run(() => setEmailOtpEnabled(false, ADMIN, META));
    expect((await fx.run(() => readPublicConfig({}))).emailOtpEnabled).toBe(false);
    await fx.run(() => setEmailOtpEnabled(true, ADMIN, META));
    expect((await fx.run(() => readPublicConfig({}))).emailOtpEnabled).toBe(true);
  });

  it("keeps the value with a TTL, under its own key", async () => {
    await fx.run(() => readPublicConfig({}));
    const page = await fx.run(() => kv.list({ prefix: "setting:" }));
    expect(page.keys.map((key) => key.name)).toEqual(["setting:email-otp-enabled"]);
    expect(page.keys[0]?.expiration).toBeGreaterThan(Date.now() / 1000);
  });
});

describe("discovery documents (KV)", () => {
  it("builds each origin's document once, and keeps only a 200", async () => {
    let builds = 0;
    const build = async () => {
      builds += 1;
      return { status: 200, body: `{"issuer":"${ORIGIN}","n":${builds}}` };
    };
    const first = await fx.run(() => cachedDiscovery("openid-configuration", ORIGIN, build));
    const second = await fx.run(() => cachedDiscovery("openid-configuration", ORIGIN, build));
    expect(second).toEqual(first);
    expect(builds).toBe(1);
    // Another kind, another origin: their own entries.
    await fx.run(() => cachedDiscovery("oauth-authorization-server", ORIGIN, build));
    await fx.run(() => cachedDiscovery("openid-configuration", "https://other.test", build));
    expect(builds).toBe(3);

    let failures = 0;
    const failing = async () => {
      failures += 1;
      return { status: 429, body: "{}" };
    };
    await fx.run(() => cachedDiscovery("openid-configuration", "https://busy.test", failing));
    await fx.run(() => cachedDiscovery("openid-configuration", "https://busy.test", failing));
    expect(failures).toBe(2);
  });
});

describe("one read per request", () => {
  it("shares a load within a request, never across requests, and forgets on write", async () => {
    const memo = requestMemo<number>();
    let loads = 0;
    const load = async () => {
      loads += 1;
      return loads;
    };
    const both = await fx.run(async () => [await memo.get("k", load), await memo.get("k", load)]);
    expect(both).toEqual([1, 1]);
    expect(await fx.run(() => memo.get("k", load))).toBe(2);
    const forgotten = await fx.run(async () => {
      await memo.get("k", load);
      memo.forget("k");
      return memo.get("k", load);
    });
    expect(forgotten).toBe(4);
  });

  it("reads a client's policy once per request, and again after a write in it", async () => {
    await setPolicy("app-1", 0, 0);
    const seen = await fx.run(async () => {
      const before = await readClientStaffOnly("app-1");
      // Changed behind the domain code's back: this request keeps the row it read.
      await setPolicy("app-1", 1, 1);
      return [before, await readClientStaffOnly("app-1"), await readClientTestSignIn("app-1")];
    });
    expect(seen).toEqual([false, false, false]);
    // The next request reads the primary again.
    expect(await fx.run(() => readClientStaffOnly("app-1"))).toBe(true);
    // A write through the domain code in the same request is seen at once.
    const afterWrite = await fx.run(async () => {
      await readClientStaffOnly("app-1");
      await setClientStaffOnly("app-1", false);
      return readClientStaffOnly("app-1");
    });
    expect(afterWrite).toBe(false);
  });
});
