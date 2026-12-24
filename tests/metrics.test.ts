// Sign-in, token and staff-change counts in Analytics Engine (src/lib/metrics.ts), through the REAL
// src/auth.ts (tests/auth-harness.ts) and the oRPC router over Void's local D1. createTestEnv() has
// no Analytics Engine, so a fake dataset sits under the binding name (as tests/_fake-queue.ts does
// for queues). What matters besides the labels: no data point ever carries an email address.
import { call } from "@orpc/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { router } from "../src/app/router";
import {
  METRICS_BINDING,
  authRouteOf,
  grantKindOf,
  metricLabel,
  oauthClientOf,
  recordAuthRequest,
  recordMetric,
} from "../src/lib/metrics";
import {
  Browser,
  Mailbox,
  authWorld,
  codeFor,
  insertClient,
  pkce,
  redeem,
  tokenRequest,
} from "./auth-harness";
import { asSignedCli } from "./_callers";
import { setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const USER = "someone@remy-id.test";

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());

interface Point {
  indexes: Array<string>;
  blobs: Array<string>;
  doubles: Array<number>;
}

/** Analytics Engine's binding: keeps what was written. */
class FakeDataset {
  readonly points: Array<Point> = [];
  writeDataPoint(point: Point): void {
    this.points.push(point);
  }
  /** [event, kind, outcome, reason, client] of each point (country and numbers left out). */
  rows(event?: string): Array<Array<string>> {
    return this.points
      .filter((p) => !event || p.blobs[0] === event)
      .map((p) => p.blobs.slice(0, 5));
  }
}

let dataset = new FakeDataset();
beforeEach(() => {
  dataset = new FakeDataset();
  Reflect.set(fx.t.env, METRICS_BINDING, dataset);
});
afterEach(() => {
  Reflect.deleteProperty(fx.t.env, METRICS_BINDING);
});

function expectNoPersonalData(points: ReadonlyArray<Point>) {
  for (const point of points) {
    for (const blob of point.blobs) {
      expect(blob).not.toContain("@");
    }
  }
}

describe("labels", () => {
  it("writes a label only when it looks like one", () => {
    expect(metricLabel("email-otp")).toBe("email-otp");
    expect(metricLabel("someone@example.com")).toBe("other");
    expect(metricLabel("two words")).toBe("other");
    expect(metricLabel("x".repeat(65))).toBe("other");
    expect(metricLabel(null)).toBe("");
  });

  it("names Better Auth's routes and nothing else", () => {
    expect(authRouteOf("/api/auth/oauth2/token")).toBe("/oauth2/token");
    expect(authRouteOf("/api/auth/callback/google")).toBe("/callback/google");
    expect(authRouteOf("/api/auth/some/thing/else")).toBe("other");
  });

  it("reads the grant type and the client id, from the body or Basic auth", () => {
    expect(grantKindOf({ grant_type: "refresh_token" })).toBe("refresh_token");
    expect(grantKindOf({ grant_type: "urn:ietf:params:oauth:grant-type:token-exchange" })).toBe(
      "token_exchange",
    );
    expect(grantKindOf({})).toBe("none");
    expect(oauthClientOf({ body: { client_id: "remy-sport" } })).toBe("remy-sport");
    const headers = new Headers({ authorization: `Basic ${btoa("remy-docs:secret")}` });
    expect(oauthClientOf({ headers })).toBe("remy-docs");
  });

  it("without the binding, records nothing and never throws", () => {
    Reflect.deleteProperty(fx.t.env, METRICS_BINDING);
    expect(() =>
      recordMetric({ event: "sign_in", kind: "email-otp", outcome: "success" }),
    ).not.toThrow();
  });
});

describe("what src/auth.ts, the audit door and the /api/auth middleware record", () => {
  it("a code sign-in, a wrong code, a code redeemed for tokens and a bad token request", async () => {
    const w = await authWorld(fx, ADMIN);
    const client = await insertClient(fx.db, "remy-example");
    const browser = new Browser(w, mail);
    expect((await browser.signIn(USER)).status).toBe(200);
    expect(dataset.rows("code_send")).toEqual([["code_send", "email", "success", "sent", ""]]);
    expect(dataset.rows("sign_in")).toEqual([["sign_in", "email-otp", "success", "", ""]]);

    const wrong = await new Browser(w, mail).postJson("/sign-in/email-otp", {
      email: USER,
      otp: "000000",
    });
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    const failed = dataset.rows("sign_in").at(-1);
    expect(failed?.slice(0, 3)).toEqual(["sign_in", "email-otp", "failure"]);
    expect(failed?.[3]).toBeTruthy();

    const p = pkce();
    const code = await codeFor(browser, client, p);
    expect(code).toBeTruthy();
    expect((await redeem(w, client, code ?? "", p)).status).toBe(200);
    const refused = await tokenRequest(w, client, {
      grant_type: "authorization_code",
      code: "bad",
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    const tokens = dataset.rows("token");
    expect(tokens[0]).toEqual(["token", "authorization_code", "success", "", "remy-example"]);
    expect(tokens[1]?.slice(0, 3)).toEqual(["token", "authorization_code", "failure"]);
    expect(tokens[1]?.[3]).toMatch(/^invalid_/);
    expect(tokens[1]?.[4]).toBe("remy-example");

    expectNoPersonalData(dataset.points);
  });

  it("a staff-only app turning someone away is a refusal, by gate", async () => {
    const w = await authWorld(fx, ADMIN);
    const client = await insertClient(fx.db, "staff-tool", { staffOnly: true });
    const browser = new Browser(w, mail);
    await browser.signIn(USER);
    expect(await codeFor(browser, client, pkce())).toBeNull();
    expect(dataset.rows("refused")).toEqual([
      ["refused", "staff_only", "refused", "redirect", "staff-tool"],
    ]);
    expectNoPersonalData(dataset.points);
  });

  it("a staff change through the audit door: the procedure and how it ended, no actor", async () => {
    await call(router.keys.prune, {}, { context: asSignedCli(fx.env) });
    await call(router.keys.revoke, { keyId: "nope" }, { context: asSignedCli(fx.env) }).catch(
      () => undefined,
    );
    expect(dataset.rows("admin_change")).toEqual([
      ["admin_change", "keys.prune", "success", "", ""],
      ["admin_change", "keys.revoke", "failure", "NOT_FOUND", ""],
    ]);
    expectNoPersonalData(dataset.points);
  });

  it("an /api/auth answer: route, status, latency; a 429 is a rate-limit refusal", () => {
    recordAuthRequest(new Request("https://id.test/api/auth/oauth2/token"), 429, 3);
    recordAuthRequest(new Request("https://id.test/api/auth/jwks"), 200, 12.4);
    expect(dataset.points).toEqual([
      {
        indexes: ["http"],
        blobs: ["http", "/oauth2/token", "refused", "rate_limit", "", ""],
        doubles: [3, 429],
      },
      {
        indexes: ["http"],
        blobs: ["http", "/jwks", "success", "", "", ""],
        doubles: [12, 200],
      },
    ]);
  });
});
