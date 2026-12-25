// /health and /health?deep=1 over HTTP on the built Worker (Void's createTestApp(); `bun run test`
// builds first): plain /health is byte for byte what it was, the deep answer is never cached, says
// 503 when a part fails, and is limited per IP by HEALTH_DEEP_LIMITER. The checks themselves are
// tests/deep-health.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp } from "void/testing";
import type { TestApp } from "void/testing";
import { AUTH_LIMITERS } from "../src/lib/auth-rate-limits";
import { DeepHealthSchema, deepChecksComplete } from "../src/lib/deep-health-spec";
import { REMY_ID_COMMIT, REMY_ID_VERSION } from "../src/lib/version";

/** A deployed-looking origin (tests/http.test.ts says why); `.test` never resolves. */
const ORIGIN = "https://remy-id.test";

let app: TestApp;

beforeAll(async () => {
  app = await createTestApp({
    vars: { BETTER_AUTH_SECRET: "remy-id-deep-health-test-secret-0123456789abcdef" },
  });
});

afterAll(async () => {
  await app?.dispose();
});

function get(path: string, ip: string, origin = ORIGIN): Promise<Response> {
  return app.fetch(`${origin}${path}`, { headers: { "cf-connecting-ip": ip }, redirect: "manual" });
}

describe("/health", () => {
  it("answers as it always has, byte for byte, with no limit", async () => {
    for (let i = 0; i < AUTH_LIMITERS.healthDeep.simple.limit + 2; i++) {
      const response = await get("/health", "203.0.113.1");
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(
        JSON.stringify({
          ok: true,
          service: "remy-id",
          version: REMY_ID_VERSION,
          commit: REMY_ID_COMMIT,
        }),
      );
    }
  });

  it("?deep=1 checks each part, never cached; on a local server missing email only warns", async () => {
    const response = await get("/health?deep=1", "203.0.113.2", app.url.origin);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const report = DeepHealthSchema.parse(await response.json());
    expect(deepChecksComplete(report.checks)).toBe(true);
    expect(report.checks.find((c) => c.id === "database")?.status).toBe("ok");
    expect(report.checks.find((c) => c.id === "kv")?.status).toBe("ok");
    expect(response.status).toBe(report.ok ? 200 : 503);
  });

  it("?deep=1 says 503 on a deployed Worker with a part that fails, naming no id", async () => {
    // The test build has Email Sending's binding but not the sender a deploy adds (`email.from`),
    // so on a deployed-looking host the email check fails; locally (above) it only warns.
    const response = await get("/health?deep=1", "203.0.113.3");
    const report = DeepHealthSchema.parse(await response.json());
    expect(response.status).toBe(503);
    expect(report.ok).toBe(false);
    expect(report.checks.filter((c) => c.status === "fail")).toEqual([
      expect.objectContaining({
        id: "email",
        detail: "Missing the sender: sign-in codes can't be sent",
      }),
    ]);
    expect(report.checks.find((c) => c.id === "queues")?.status).toBe("ok");
    // No D1 or KV id, no key id, no address.
    expect(JSON.stringify(report)).not.toMatch(/[0-9a-f]{32}|@/);
  });

  it("?deep=1 is limited per IP: past the limit within a minute, 429 like the sign-in limits", async () => {
    const limit = AUTH_LIMITERS.healthDeep.simple.limit;
    // The local limiter starts a new count when the clock minute changes: if it changed during
    // the requests, try again from a fresh IP.
    for (let attempt = 0; attempt < 3; attempt++) {
      const minute = Math.floor(Date.now() / 60_000);
      const ip = `198.51.100.${10 + attempt}`;
      const statuses: Array<number> = [];
      for (let i = 0; i <= limit; i++) {
        statuses.push((await get("/health?deep=1", ip)).status);
      }
      if (Math.floor(Date.now() / 60_000) !== minute) {
        continue;
      }
      expect(statuses.slice(0, limit).every((s) => s === 200 || s === 503)).toBe(true);
      expect(statuses[limit]).toBe(429);
      const refused = await get("/health?deep=1", ip);
      expect(refused.headers.get("Retry-After")).toBe("60");
      // Another IP is not held back, and neither is plain /health.
      expect((await get("/health?deep=1", "198.51.100.99")).status).not.toBe(429);
      expect((await get("/health", ip)).status).toBe(200);
      return;
    }
    throw new Error("the clock minute changed during every attempt");
  });
});
