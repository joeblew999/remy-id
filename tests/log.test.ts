// Remy ID's log lines (server/lib/log.ts, plans/observability.md): one JSON line per event at the audit
// door, logAudit and the crons, with labels only: no address, IP, user agent, token or user id, and
// no Drizzle `params` from an error.
import { call } from "@orpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { MockInstance } from "vite-plus/test";
import { router } from "../server/app/router";
import { logAudit } from "../server/lib/admin/audit";
import { logEvent, logJob, logLabel, logPayload } from "../server/lib/shared/log";
import { asSignedCli } from "./_callers";
import { row, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });

type Level = "info" | "warn" | "error";
let spies: Record<Level, MockInstance> | null = null;

beforeEach(() => {
  spies = {
    info: vi.spyOn(console, "info").mockImplementation(() => undefined),
    warn: vi.spyOn(console, "warn").mockImplementation(() => undefined),
    error: vi.spyOn(console, "error").mockImplementation(() => undefined),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  spies = null;
});

/** Every line logged at `level`, parsed. */
function lines(level: Level): Array<object> {
  return (spies?.[level].mock.calls ?? []).flatMap((args) => {
    const first: unknown = args[0];
    if (typeof first !== "string" || !first.startsWith("{")) {
      return [];
    }
    const parsed: unknown = JSON.parse(first);
    return typeof parsed === "object" && parsed !== null ? [{ ...parsed }] : [];
  });
}

/** Every line at every level, as one string (for "never appears" checks). */
function everything(): string {
  return (["info", "warn", "error"] as const)
    .flatMap((level) => spies?.[level].mock.calls ?? [])
    .map((args) => args.map(String).join(" "))
    .join("\n");
}

describe("logPayload keeps labels and drops personal data", () => {
  it("passes labels and turns anything else into `other`", () => {
    expect(logLabel("clients.update")).toBe("clients.update");
    expect(logLabel("someone@example.test")).toBe("other");
    expect(logLabel("two words")).toBe("other");
    expect(logLabel("x".repeat(65))).toBe("other");
    expect(
      logPayload({
        outcome: "failed",
        procedure: "clients.update",
        code: "NOT_FOUND",
        method: "someone@example.test",
        durationMs: 12.6,
      }),
    ).toEqual({
      outcome: "failed",
      procedure: "clients.update",
      code: "NOT_FOUND",
      method: "other",
      durationMs: 13,
    });
  });

  it("logs an error's name, message, stack and cause, scrubbed, never its other fields", () => {
    const cause = new Error("D1_ERROR: no such table: audit_log");
    const error = Object.assign(
      new Error(
        "Failed query: insert into audit_log values (?, ?, ?)\nparams: someone@example.test,203.0.113.9,Mozilla/5.0",
        { cause },
      ),
      { params: ["someone@example.test", "203.0.113.9"], token: "secret-token" },
    );
    const payload = logPayload({ outcome: "error", error });
    const text = JSON.stringify(payload);
    expect(text).not.toContain("example.test");
    expect(text).not.toContain("203.0.113.9");
    expect(text).not.toContain("Mozilla");
    expect(text).not.toContain("secret-token");
    expect(payload.error).toMatchObject({
      name: "Error",
      message: "Failed query: insert into audit_log values (?, ?, ?)\nparams: [hidden]",
      cause: { name: "Error", message: "D1_ERROR: no such table: audit_log" },
    });
  });

  it("keeps a cron's counts and drops odd keys and values", () => {
    expect(
      logPayload({
        outcome: "ok",
        counts: { session: 3, finished: true, minted: "kid_123", "bad key": 1, who: "a@b.test" },
      }).counts,
    ).toEqual({ session: 3, finished: true, minted: "kid_123", who: "other" });
  });
});

describe("logEvent picks the level from the outcome", () => {
  it("ok → info, failed and refused → warn, error → error; the event is the line's msg", () => {
    logEvent("auth.sign_in", { outcome: "ok", method: "google" });
    logEvent("auth.sign_in_failed", { outcome: "failed", method: "email-otp" });
    logEvent("auth.otp_blocked", { outcome: "refused" });
    logEvent("rpc.change", { outcome: "error", code: "INTERNAL_SERVER_ERROR" });
    expect(lines("info")).toEqual([{ msg: "auth.sign_in", outcome: "ok", method: "google" }]);
    expect(lines("warn")).toEqual([
      { msg: "auth.sign_in_failed", outcome: "failed", method: "email-otp" },
      { msg: "auth.otp_blocked", outcome: "refused" },
    ]);
    expect(lines("error")).toEqual([
      { msg: "rpc.change", outcome: "error", code: "INTERNAL_SERVER_ERROR" },
    ]);
  });
});

describe("logJob: one line per cron run", () => {
  it("logs the counts a run returns", async () => {
    await logJob("cleanup", async () => ({ session: 2, finished: true }));
    expect(lines("info")).toEqual([
      {
        msg: "cron.cleanup",
        outcome: "ok",
        durationMs: expect.any(Number),
        counts: { session: 2, finished: true },
      },
    ]);
  });

  it("logs a run that throws as an error and throws on", async () => {
    await expect(
      logJob("security_events", async () => {
        throw new Error("queue down");
      }),
    ).rejects.toThrow("queue down");
    expect(lines("error")).toMatchObject([
      { msg: "cron.security_events", outcome: "error", error: { message: "queue down" } },
    ]);
  });
});

describe("the doors log one line per event, with the audit row's id and no actor", () => {
  it("logAudit: the action, outcome, row id and sign-in method", async () => {
    await logAudit({
      action: "auth.sign_in_failed",
      actorEmail: "someone@example.test",
      target: "email-otp",
      detail: "Invalid or expired OTP code",
      meta: { ip: "203.0.113.9", country: "TH", userAgent: "Mozilla/5.0" },
    });
    await logAudit({ action: "auth.otp_blocked", target: "someone@example.test" });
    const saved = await row<{ id: string }>(
      fx.db,
      "SELECT id FROM audit_log WHERE action = 'auth.sign_in_failed'",
    );
    expect(lines("warn")).toEqual([
      { msg: "auth.sign_in_failed", outcome: "failed", auditId: saved?.id, method: "email-otp" },
      { msg: "auth.otp_blocked", outcome: "failed", auditId: expect.any(String) },
    ]);
    const text = everything();
    expect(text).not.toContain("example.test");
    expect(text).not.toContain("203.0.113.9");
    expect(text).not.toContain("Mozilla");
  });

  it("the audit door: the procedure, outcome, code, time and row id of each change", async () => {
    await expect(
      call(
        router.clients.update,
        { clientId: "nope", name: "X" },
        { context: asSignedCli(fx.env) },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const saved = await row<{ id: string }>(
      fx.db,
      "SELECT id FROM audit_log WHERE procedure = 'clients.update'",
    );
    expect(lines("warn")).toEqual([
      {
        msg: "rpc.change",
        outcome: "failed",
        procedure: "clients.update",
        code: "NOT_FOUND",
        durationMs: expect.any(Number),
        auditId: saved?.id,
      },
    ]);
    expect(everything()).not.toContain(ADMIN);
  });
});
