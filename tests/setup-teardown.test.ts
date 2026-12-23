// Teardown + setup for every checklist item (CLI ↔ Web ↔ MCP), focused on the two that used to be
// "not removable": email codes (a D1 switch the Worker flips itself) and core secrets (Worker
// secrets only a terminal can change; without BETTER_AUTH_SECRET the Worker must fail closed).
import { McpServer } from "@modelcontextprotocol/server";
import { oc } from "@orpc/contract";
import { McpRegistrar, mcp } from "@orpc/mcp";
import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { router } from "../src/app/router";
import type { D1DatabaseLike } from "../src/lib/admin";
import { assertAuthSecret } from "../src/lib/auth-secret";
import { MCP_WRITE_TOOL_RULES, isExposedMcpTool } from "../src/lib/mcp-tools";
import { EMAIL_OTP_DETAIL, removeCommand, setupItem } from "../src/lib/setup-checklist";
import {
  EMAIL_OTP_SETTING_KEY,
  isEmailOtpEnabled,
  isEmailOtpPath,
  setEmailOtpEnabled,
} from "../src/lib/settings";

const ADMIN = "admin@remy-id.test";
const META = { ip: null, country: null, userAgent: null };

interface FakeD1 extends D1DatabaseLike {
  settings: Map<string, { value: string; updatedBy: string | null }>;
  audit: Array<{ action: string; actorEmail: string | null; target: string | null }>;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * In-memory stand-in for the D1 queries settings.ts and audit.ts run. Any other query (e.g. the
 * MCP client lookup in setup.status) throws, which those callers treat as "not there".
 */
function fakeD1(): FakeD1 {
  const settings: FakeD1["settings"] = new Map();
  const audit: FakeD1["audit"] = [];
  function exec(query: string, values: Array<unknown>) {
    const sql = query.replaceAll(/\s+/g, " ").trim();
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS") || sql.startsWith("ALTER TABLE audit_log")) {
      return { row: null };
    }
    if (sql.startsWith("SELECT value FROM runtime_setting WHERE key = ?")) {
      const row = settings.get(String(values[0]));
      return { row: row ? { value: row.value } : null };
    }
    if (sql.startsWith("INSERT INTO runtime_setting")) {
      settings.set(String(values[0]), { value: String(values[1]), updatedBy: str(values[3]) });
      return { row: null };
    }
    if (sql.startsWith("INSERT INTO audit_log")) {
      audit.push({ action: String(values[1]), actorEmail: str(values[2]), target: str(values[3]) });
      return { row: null };
    }
    throw new Error(`fake D1: unexpected query: ${sql}`);
  }
  return {
    settings,
    audit,
    prepare(query: string) {
      const bound = (values: Array<unknown>) => ({
        first: async <T>() => {
          const { row } = exec(query, values);
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double
          return row as T | null;
        },
        all: async <T>() => {
          exec(query, values);
          const results: Array<T> = [];
          return { results };
        },
        run: async () => exec(query, values),
      });
      return { bind: (...values: Array<unknown>) => bound(values), all: bound([]).all };
    },
  };
}

describe("email codes switch (D1)", () => {
  it("covers every emailOTP plugin endpoint and nothing else", () => {
    for (const path of [
      "/email-otp/send-verification-otp",
      "/email-otp/check-verification-otp",
      "/email-otp/verify-email",
      "/email-otp/request-password-reset",
      "/email-otp/reset-password",
      "/email-otp/request-email-change",
      "/email-otp/change-email",
      "/sign-in/email-otp",
      "/forget-password/email-otp",
    ]) {
      expect(isEmailOtpPath(path), path).toBe(true);
    }
    for (const path of [
      "/sign-in/social",
      "/oauth2/authorize",
      "/get-session",
      "/callback/google",
    ]) {
      expect(isEmailOtpPath(path), path).toBe(false);
    }
  });

  it("is on by default: no database, no row, or an unreadable table", async () => {
    expect(await isEmailOtpEnabled(undefined)).toBe(true);
    expect(await isEmailOtpEnabled(fakeD1())).toBe(true);
    const broken: D1DatabaseLike = {
      prepare() {
        throw new Error("D1 down");
      },
    };
    expect(await isEmailOtpEnabled(broken)).toBe(true);
  });

  it("turns off and back on, says when nothing changed, and audits each change", async () => {
    const db = fakeD1();
    expect(await setEmailOtpEnabled(db, false, ADMIN, META)).toBe(true);
    expect(await isEmailOtpEnabled(db)).toBe(false);
    expect(await setEmailOtpEnabled(db, false, ADMIN, META)).toBe(false);
    expect(await setEmailOtpEnabled(db, true, ADMIN, META)).toBe(true);
    expect(await isEmailOtpEnabled(db)).toBe(true);
    expect(await setEmailOtpEnabled(db, true, ADMIN, META)).toBe(false);

    expect(db.settings.get(EMAIL_OTP_SETTING_KEY)).toEqual({ value: "on", updatedBy: ADMIN });
    expect(db.audit).toEqual([
      { action: "setup.email_otp_disabled", actorEmail: ADMIN, target: "email-otp" },
      { action: "setup.email_otp_enabled", actorEmail: ADMIN, target: "email-otp" },
    ]);
  });
});

describe("core secrets fail closed", () => {
  it("never signs with a default secret outside localhost", () => {
    const remote = "https://remy-id.ubuntusoftware.net/api/auth/get-session";
    expect(() => assertAuthSecret({ BETTER_AUTH_SECRET: "s" }, remote)).not.toThrow();
    expect(() => assertAuthSecret({}, remote)).toThrow(/BETTER_AUTH_SECRET is not set/);
    expect(() =>
      assertAuthSecret({ BETTER_AUTH_SECRET: "" }, "http://192.168.1.5:5173/"),
    ).toThrow();
    expect(() => assertAuthSecret({}, "https://dev-tunnel.trycloudflare.com/")).toThrow();
    // Local dev server (Void's dev secret) and build tools without a request are fine.
    expect(() => assertAuthSecret({}, "http://localhost:5173/api/auth/ok")).not.toThrow();
    expect(() => assertAuthSecret({}, "http://127.0.0.1:5173/")).not.toThrow();
    expect(() => assertAuthSecret({}, undefined)).not.toThrow();
  });
});

const tool = (name: string, annotations: Record<string, boolean>) =>
  oc.meta(mcp.tool({ name, title: name, description: name, annotations })).input(z.object({}));

describe("MCP write tools", () => {
  it("exposes allow-listed write tools only with readOnlyHint false and the listed destructiveHint", () => {
    expect(MCP_WRITE_TOOL_RULES).toEqual({
      setup_remove: { destructive: true },
      setup_restore: { destructive: false },
    });
    const ok = { readOnlyHint: false };
    expect(isExposedMcpTool(tool("setup_remove", { ...ok, destructiveHint: true }))).toBe(true);
    expect(isExposedMcpTool(tool("setup_restore", { ...ok, destructiveHint: false }))).toBe(true);
    // Wrong or missing hints, or a mutation that isn't allow-listed, stay hidden.
    expect(isExposedMcpTool(tool("setup_remove", { ...ok, destructiveHint: false }))).toBe(false);
    expect(isExposedMcpTool(tool("setup_restore", { ...ok, destructiveHint: true }))).toBe(false);
    expect(isExposedMcpTool(tool("setup_restore", ok))).toBe(false);
    expect(isExposedMcpTool(tool("clients_register", { ...ok, destructiveHint: false }))).toBe(
      false,
    );
    expect(isExposedMcpTool(tool("toString", ok))).toBe(false);
  });
});

/** Everything required is set up, so the email-code switch decides what comes next. */
function adminContext(db: D1DatabaseLike) {
  return {
    userEmail: ADMIN,
    env: {
      ADMIN_EMAILS: ADMIN,
      BETTER_AUTH_SECRET: "test-only",
      TURNSTILE_SITE_KEY: "site",
      TURNSTILE_SECRET_KEY: "secret",
      DB: db,
    },
  };
}

describe("setup.remove / setup.restore (Web, MCP and the signed CLI share these)", () => {
  it("turns email codes off and on again, and setup.status follows", async () => {
    const db = fakeD1();
    const context = adminContext(db);

    const off = await call(router.setup.remove, { id: "email-otp" }, { context });
    expect(off).toMatchObject({ id: "email-otp", outcome: "removed", steps: [] });
    expect(off.message).toContain("setup.restore");
    expect(await isEmailOtpEnabled(db)).toBe(false);
    expect((await call(router.setup.remove, { id: "email-otp" }, { context })).outcome).toBe(
      "absent",
    );

    const status = await call(router.setup.status, {}, { context });
    expect(status.emailOtpEnabled).toBe(false);
    expect(status.readiness.find((r) => r.id === "email-otp")).toMatchObject({
      status: "missing",
      detail: EMAIL_OTP_DETAIL.off,
      command: "bun run setup email-otp",
      removeVia: "server",
      restoreVia: "server",
    });
    expect(status.nextAction).toMatchObject({
      id: "email-otp",
      title: setupItem("email-otp").nextTitle,
      command: "bun run setup email-otp",
    });

    const on = await call(router.setup.restore, { id: "email-otp" }, { context });
    expect(on).toMatchObject({ id: "email-otp", outcome: "restored", command: null });
    expect((await call(router.setup.restore, { id: "email-otp" }, { context })).outcome).toBe(
      "already",
    );
    const after = await call(router.setup.status, {}, { context });
    expect(after.emailOtpEnabled).toBe(true);
    expect(after.readiness.find((r) => r.id === "email-otp")).toMatchObject({
      status: "ok",
      detail: EMAIL_OTP_DETAIL.on,
      command: null,
    });
    expect(db.audit.map((e) => e.action)).toEqual([
      "setup.email_otp_disabled",
      "setup.email_otp_enabled",
    ]);
  });

  it("hands core secrets (and every NodeWarden item) to the terminal, never their values", async () => {
    const context = adminContext(fakeD1());
    const removed = await call(router.setup.remove, { id: "core-secrets" }, { context });
    expect(removed).toMatchObject({
      outcome: "terminal",
      command: "bun run setup secrets -- --remove",
      steps: [],
    });
    expect(removed.message).toContain("--keep-vault");
    expect(removed.command).toBe(removeCommand("core-secrets"));
    expect(JSON.stringify(removed)).not.toContain("test-only");

    for (const id of ["core-secrets", "turnstile", "google", "apple", "mcp"] as const) {
      const restored = await call(router.setup.restore, { id }, { context });
      expect(restored, id).toMatchObject({ outcome: "terminal", command: setupItem(id).command });
    }
  });

  it("publishes setup_restore over MCP as a non-destructive write", async () => {
    const registered = await new McpRegistrar(router, {
      filter: (procedure) => isExposedMcpTool(procedure),
    }).register(new McpServer({ name: "test", version: "0" }), {
      context: { userEmail: ADMIN, env: {} },
    });
    expect(registered.tools.setup_restore?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(registered.tools.setup_remove?.annotations).toMatchObject({ destructiveHint: true });
  });
});
