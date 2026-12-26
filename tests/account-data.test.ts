// The person's own data (server/lib/account-data.ts): `account.signIns.list` (their sign-in history,
// paged) and `account.export` ("Download my data"), over Remy ID's real schema on Void's local D1.
// Only their own rows, never a token or staff's words, each growing list capped and marked when
// cut, and every read through audit_log_actorEmail_createdAt_id_idx (a query plan check), so it
// costs the same at 1M people. Who may call them is tests/access.test.ts.
import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { router } from "../server/app/router";
import type { AccountCaller } from "../server/app/rpc";
import { activityQuery, signInPageQuery } from "../server/lib/account/account-data";
import { EXPORT_FORMAT, EXPORT_LIMITS } from "../server/lib/account/account-data-types";
import { AUDIT_RETENTION_DAYS } from "../server/lib/admin/admin-catalog";
import { INVALID_CURSOR } from "../server/lib/shared/keyset";
import { asCaller } from "./_callers";
import { exec, rows, setupTestEnv } from "./_env";

const ME: AccountCaller = {
  userId: "u-me",
  sessionId: "s-laptop",
  email: "me@remy-id.test",
  name: "Me",
  emailVerified: true,
};
const OTHER = "other@remy-id.test";
const DAY = 86_400_000;
const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/** base64url of a string, as tokens and cursors carry it. */
function b64url(text: string): string {
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
/** A stored id_token's claims (unsigned: the export reads only the payload). */
const ID_TOKEN = `e30.${b64url(JSON.stringify({ email: "me@gmail.test", email_verified: true }))}.sig`;

const fx = setupTestEnv({ ADMIN_EMAILS: "admin@remy-id.test" });

function context() {
  return { context: asCaller(ME, fx.env) };
}

interface AuditRow {
  id: string;
  action: string;
  actor: string | null;
  target?: string | null;
  at: number;
  detail?: string;
  country?: string | null;
}

async function audit(...list: Array<AuditRow>): Promise<void> {
  for (const r of list) {
    await exec(
      fx.db,
      `INSERT INTO audit_log (id, action, actorEmail, target, detail, ip, country, userAgent, createdAt, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      r.id,
      r.action,
      r.actor,
      r.target ?? null,
      r.detail ?? "staff words",
      "203.0.113.7",
      r.country ?? "TH",
      MAC,
      r.at,
      r.action.includes("failed") || r.action.includes("blocked") ? "failed" : "success",
    );
  }
}

async function world(): Promise<number> {
  const now = Date.now();
  for (const [id, email] of [
    ["u-me", ME.email],
    ["u-other", OTHER],
  ]) {
    await exec(
      fx.db,
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, locale) VALUES (?, ?, ?, 1, ?, ?, 'th')",
      id,
      id === "u-me" ? "Me" : "Other",
      email,
      now - 10 * DAY,
      now - DAY,
    );
  }
  await exec(
    fx.db,
    `INSERT INTO account (id, accountId, providerId, userId, accessToken, refreshToken, idToken, createdAt, updatedAt)
     VALUES ('a-google', 'google-sub-1', 'google', 'u-me', 'ACCESS-SECRET', 'REFRESH-SECRET', ?, ?, ?)`,
    ID_TOKEN,
    now - 5 * DAY,
    now - 5 * DAY,
  );
  for (const [id, token, userId] of [
    ["s-laptop", "TOKEN-LAPTOP", "u-me"],
    ["s-phone", "TOKEN-PHONE", "u-me"],
    ["s-theirs", "TOKEN-THEIRS", "u-other"],
  ]) {
    await exec(
      fx.db,
      `INSERT INTO session (id, token, userId, createdAt, updatedAt, expiresAt, userAgent, ipAddress, city, country)
       VALUES (?, ?, ?, ?, ?, ?, ?, '203.0.113.7', 'Bangkok', 'TH')`,
      id,
      token,
      userId,
      now - DAY,
      now - 60_000,
      now + DAY,
      MAC,
    );
  }
  await exec(
    fx.db,
    `INSERT INTO oauthClient (id, clientId, name, redirectUris, createdAt, updatedAt) VALUES ('c1', 'remy-sport', 'Remy Sport', '[]', ?, ?)`,
    now,
    now,
  );
  await exec(
    fx.db,
    `INSERT INTO oauthConsent (id, clientId, userId, scopes, createdAt, updatedAt) VALUES ('g1', 'remy-sport', 'u-me', '["openid","email"]', ?, ?)`,
    now - 2 * DAY,
    now - 2 * DAY,
  );
  return now;
}

describe("account.signIns.list", () => {
  it("answers the caller's sign-ins, failed and refused ones, newest first; nothing else, nobody else", async () => {
    const now = await world();
    await audit(
      { id: "1", action: "auth.sign_in", actor: ME.email, target: "email-otp", at: now - 5000 },
      { id: "2", action: "auth.otp_sent", actor: ME.email, target: "email-otp", at: now - 4000 },
      {
        id: "3",
        action: "auth.sign_in_failed",
        actor: ME.email,
        target: "email-otp",
        at: now - 3000,
      },
      { id: "4", action: "auth.sign_in", actor: OTHER, target: "google", at: now - 2500 },
      {
        id: "5",
        action: "auth.sign_in_blocked",
        actor: ME.email,
        target: "sign-in",
        at: now - 2000,
      },
      {
        id: "6",
        action: "auth.sign_in",
        actor: ME.email,
        target: "google",
        at: now - 1000,
        country: "T1",
      },
      { id: "7", action: "grant.revoked", actor: ME.email, target: "remy-sport", at: now - 500 },
    );
    const page = await call(router.account.signIns.list, {}, context());
    expect(page.keptDays).toBe(AUDIT_RETENTION_DAYS);
    expect(page.nextCursor).toBeNull();
    expect(page.items.map((event) => [event.id, event.outcome, event.method])).toEqual([
      ["6", "success", "google"],
      ["5", "refused", null],
      ["3", "failure", "email-otp"],
      ["1", "success", "email-otp"],
    ]);
    expect(page.items[0]).toMatchObject({
      ip: "203.0.113.7",
      country: "T1",
      userAgent: MAC,
      device: "Chrome on macOS",
      createdAt: now - 1000,
    });
    // Never staff's words.
    expect(JSON.stringify(page)).not.toContain("staff words");
  });

  it("pages by (time, id): every row once, even when rows share a millisecond; a bad cursor is refused", async () => {
    const now = await world();
    await audit(
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `r${i}`,
        action: "auth.sign_in",
        actor: ME.email,
        target: "email-otp",
        // Three share one millisecond.
        at: i < 3 ? now - 100 : now - 1000 * i,
      })),
    );
    const seen: Array<string> = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page = await call(router.account.signIns.list, { limit: 2, cursor }, context());
      seen.push(...page.items.map((event) => event.id));
      if (!page.nextCursor) {
        break;
      }
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(["r2", "r1", "r0", "r3", "r4", "r5", "r6"]);
    await expect(
      call(router.account.signIns.list, { cursor: "not-a-cursor" }, context()),
    ).rejects.toThrow(INVALID_CURSOR);
  });

  it("follows the address the account has now", async () => {
    const now = await world();
    await audit(
      { id: "old", action: "auth.sign_in", actor: ME.email, target: "email-otp", at: now - 2000 },
      {
        id: "new",
        action: "auth.sign_in",
        actor: "me@gmail.test",
        target: "google",
        at: now - 1000,
      },
    );
    await exec(fx.db, "UPDATE user SET email = 'me@gmail.test' WHERE id = 'u-me'");
    const page = await call(router.account.signIns.list, {}, context());
    expect(page.items.map((event) => event.id)).toEqual(["new"]);
  });
});

describe("account.export", () => {
  it("is the caller's own data, never a token, a session secret or staff's words", async () => {
    const now = await world();
    await audit(
      { id: "1", action: "auth.sign_in", actor: ME.email, target: "google", at: now - 3000 },
      { id: "2", action: "grant.revoked", actor: ME.email, target: "remy-sport", at: now - 2000 },
      {
        id: "3",
        action: "user.disabled",
        actor: "admin@remy-id.test",
        target: OTHER,
        at: now - 1000,
      },
      { id: "4", action: "auth.sign_in", actor: OTHER, target: "email-otp", at: now - 500 },
    );
    const data = await call(router.account.export, {}, context());
    expect(data.format).toBe(EXPORT_FORMAT);
    expect(data.profile).toMatchObject({
      id: "u-me",
      email: ME.email,
      name: "Me",
      emailVerified: true,
      locale: "th",
      createdAt: now - 10 * DAY,
    });
    expect(data.signInMethods).toEqual([
      {
        providerId: "google",
        accountId: "google-sub-1",
        createdAt: now - 5 * DAY,
        label: "Google",
        address: "me@gmail.test",
        addressVerified: true,
      },
    ]);
    expect(data.connectedApps).toEqual([
      {
        clientId: "remy-sport",
        name: "Remy Sport",
        scopes: ["openid", "email"],
        updatedAt: now - 2 * DAY,
      },
    ]);
    expect(data.sessions.items.map((s) => [s.id, s.current, s.device])).toEqual([
      ["s-laptop", true, "Chrome on macOS"],
      ["s-phone", false, "Chrome on macOS"],
    ]);
    expect(data.sessions.items[0]?.placeLabel).toBe("Bangkok, Thailand");
    expect(data.sessions).toMatchObject({ limit: EXPORT_LIMITS.sessions, truncated: false });
    expect(data.activity).toMatchObject({
      limit: EXPORT_LIMITS.activity,
      truncated: false,
      keptDays: AUDIT_RETENTION_DAYS,
    });
    expect(data.activity.items.map((a) => [a.id, a.action, a.method])).toEqual([
      ["2", "grant.revoked", null],
      ["1", "auth.sign_in", "google"],
    ]);
    const text = JSON.stringify(data);
    for (const secret of [
      "ACCESS-SECRET",
      "REFRESH-SECRET",
      ID_TOKEN,
      "TOKEN-LAPTOP",
      "staff words",
      OTHER,
    ]) {
      expect(text, secret).not.toContain(secret);
    }
  });

  it("caps sessions and activity at EXPORT_LIMITS, newest first, and says so", async () => {
    const now = await world();
    const extra = 3;
    await fx.db.batch(
      Array.from({ length: EXPORT_LIMITS.activity + extra }, (_, i) =>
        fx.db
          .prepare(
            "INSERT INTO audit_log (id, action, actorEmail, createdAt, status) VALUES (?, 'auth.sign_in', ?, ?, 'success')",
          )
          .bind(`a${String(i).padStart(5, "0")}`, ME.email, now - i * 1000),
      ),
    );
    await fx.db.batch(
      Array.from({ length: EXPORT_LIMITS.sessions + extra }, (_, i) =>
        fx.db
          .prepare(
            "INSERT INTO session (id, token, userId, createdAt, updatedAt, expiresAt) VALUES (?, ?, 'u-me', ?, ?, ?)",
          )
          .bind(`x${i}`, `tx${i}`, now - DAY, now - DAY - i * 1000, now + DAY),
      ),
    );
    const data = await call(router.account.export, {}, context());
    expect(data.activity.items).toHaveLength(EXPORT_LIMITS.activity);
    expect(data.activity.truncated).toBe(true);
    expect(data.activity.items[0]?.id).toBe("a00000");
    expect(data.sessions.items).toHaveLength(EXPORT_LIMITS.sessions);
    expect(data.sessions.truncated).toBe(true);
    // This device first, then the most recently active.
    expect(data.sessions.items[0]?.id).toBe("s-laptop");
  });
});

/** SQLite's plan for a query, one step a line. */
async function plan(query: { toSQL(): { sql: string; params: Array<unknown> } }): Promise<string> {
  const { sql, params } = query.toSQL();
  const found = await rows<{ detail: string }>(fx.db, `EXPLAIN QUERY PLAN ${sql}`, ...params);
  return found.map((step) => step.detail).join("\n");
}

describe("1M people: one index range per person", () => {
  it("the history and the export walk audit_log_actorEmail_createdAt_id_idx, never sorting", async () => {
    const first = await plan(signInPageQuery(ME.email, undefined, 50));
    const later = await plan(
      signInPageQuery(
        ME.email,
        // A cursor as the list makes them: ["sign-ins", createdAt, id].
        b64url(JSON.stringify(["sign-ins", Date.now(), "z"])),
        50,
      ),
    );
    const exported = await plan(activityQuery(ME.email));
    for (const [name, steps] of [
      ["first page", first],
      ["later page", later],
      ["export", exported],
    ] as const) {
      expect(steps, name).toContain("audit_log_actorEmail_createdAt_id_idx");
      expect(steps, name).not.toContain("TEMP B-TREE");
    }
  });
});
