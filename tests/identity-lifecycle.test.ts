// Disabling, enabling and deleting an identity, and the notices (Security Event Tokens) Remy ID
// sends the apps that knew the person (plans/identity-lifecycle.md). Runs remy-id's REAL Better
// Auth config over the production schema (tests/auth-harness.ts): people sign in with email codes,
// apps get codes and tokens, and a fake app receiver collects the SETs and checks them with jose
// against Remy ID's own /api/auth/jwks, exactly as an app would.
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import type { JSONWebKeySet } from "jose";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { isAdminError } from "../src/lib/admin";
import {
  ACCOUNT_DISABLED_CODE,
  ACCOUNT_DISABLED_MESSAGE,
  DELETE_CONFIRM_MISMATCH,
  LAST_STAFF_MESSAGE,
  STALE_SIGN_IN_MESSAGE,
  deleteOwnIdentity,
  deleteUserByAdmin,
  disableUser,
  enableUser,
  isUserDisabled,
  resetIdentityTablesForTests,
} from "../src/lib/identity-lifecycle";
import type { ProviderRevoker } from "../src/lib/provider-revokers";
import type { LifecycleDeps } from "../src/lib/identity-lifecycle";
import {
  DELIVERY_FAILED_ACTION,
  DELIVERY_RETRY_WINDOW_MS,
  RETRY_DELAYS_MS,
  appsThatKnow,
  buildSecurityEvent,
  deliverSecurityEvents,
  listDeliveries,
  nextAttemptAt,
  prepareNotices,
  queueNotices,
  resetSecurityEventTablesForTests,
  setClientEventsUri,
  setSignerFromAuth,
  validateEventsUri,
  parseEventsUriInput,
  saveClientEventsUri,
  getClientEventsUri,
} from "../src/lib/security-events";
import type { FetchLike } from "../src/lib/security-events";
import { SET_JWT_TYP, SET_MEDIA_TYPE, riscEventUri } from "../src/lib/security-event-types";
import { revokeUserSessions } from "../src/lib/users";
import {
  BASE,
  Browser,
  ISSUER,
  authWorld,
  authorizePath,
  codeFor,
  insertClient,
  location,
  pkce,
  redeem,
  refreshTokenOf,
  tokenRequest,
} from "./auth-harness";
import type { AuthWorld } from "./auth-harness";

const mail = vi.hoisted(() => ({ sent: new Array<{ to: string; text: string }>() }));
vi.mock("void", () => ({ waitUntil: (promise: Promise<unknown>) => promise }));
vi.mock("void/email", () => ({
  sendEmail: async (message: { to: string; text: string }) => {
    mail.sent.push(message);
    return { ok: true };
  },
}));

const ADMIN = "admin@remy-id.test";
const ADMIN_2 = "admin-two@remy-id.test";
const USER = "user@remy-id.test";
const META = { ip: null, country: null, userAgent: null };
const SPORT_EVENTS = "https://sport.example/events";

beforeEach(() => {
  resetSecurityEventTablesForTests();
  resetIdentityTablesForTests();
});

interface Received {
  url: string;
  contentType: string | null;
  token: string;
}

/** The apps' events URLs: records every POST and answers with the next queued status (202). */
class Receiver {
  readonly received: Array<Received> = [];
  readonly statuses: Array<number> = [];

  readonly fetch: FetchLike = async (input, init) => {
    this.received.push({
      url: input,
      contentType: new Headers(init.headers).get("content-type"),
      token: typeof init.body === "string" ? init.body : "",
    });
    return new Response(null, { status: this.statuses.shift() ?? 202 });
  };
}

async function jwksOf(w: AuthWorld): Promise<JSONWebKeySet> {
  const res = await w.auth.handler(new Request(`${BASE}/api/auth/jwks`));
  const body: JSONWebKeySet = await res.json();
  return body;
}

/** Verifies a SET as an app would (plans/identity-lifecycle.md "For apps"). */
async function verifyAsApp(w: AuthWorld, token: string, clientId: string) {
  const { payload, protectedHeader } = await jwtVerify(token, createLocalJWKSet(await jwksOf(w)), {
    issuer: ISSUER,
    audience: clientId,
    typ: SET_JWT_TYP,
  });
  return { payload, protectedHeader };
}

/** The event URIs in a SET's `events` claim. */
function eventTypesOf(payload: unknown): Array<string> {
  const events: unknown =
    typeof payload === "object" && payload !== null && "events" in payload ? payload.events : null;
  return typeof events === "object" && events !== null ? Object.keys(events) : [];
}

/** An app's events URL that is down. */
const down: FetchLike = async () => {
  throw new TypeError("fetch failed");
};

function userIdOf(w: AuthWorld, email: string): string {
  const row = w.sqlite.prepare("SELECT id FROM user WHERE email = ?").get(email);
  return typeof row?.id === "string" ? row.id : "";
}

/** A disabled row written directly, bypassing users.disable (which refuses staff, revokes sessions). */
async function markDisabled(w: AuthWorld, userId: string): Promise<void> {
  await isUserDisabled(w.db, userId); // creates the table
  w.sqlite
    .prepare("INSERT INTO disabled_user (userId, disabledAt) VALUES (?, ?)")
    .run(userId, Date.now());
}

function count(w: AuthWorld, sql: string, ...values: Array<string>): number {
  const row = w.sqlite.prepare(sql).get(...values);
  return Number(row?.n ?? 0);
}

function auditRows(w: AuthWorld, action: string) {
  return w.sqlite
    .prepare("SELECT actorEmail, target, detail FROM audit_log WHERE action = ? ORDER BY rowid")
    .all(action);
}

async function rejection(promise: Promise<unknown>): Promise<{ status: number; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (isAdminError(error)) {
      return { status: error.adminStatus, message: error.message };
    }
    throw error;
  }
  throw new Error("expected a refusal");
}

/**
 * Remy ID with three apps: Remy Sport (events URL), Remy Docs (no events URL) and an app the
 * person never used (events URL). The person signs in and uses Sport and Docs.
 */
async function world() {
  const w = await authWorld(ADMIN);
  const sport = await insertClient(w.sqlite, "remy-sport", { name: "Remy Sport" });
  const docs = await insertClient(w.sqlite, "remy-docs", { name: "Remy Docs" });
  await insertClient(w.sqlite, "never-used", { name: "Never Used" });
  await setClientEventsUri(w.db, "remy-sport", SPORT_EVENTS);
  await setClientEventsUri(w.db, "never-used", "https://never-used.example/events");

  const user = new Browser(w, mail);
  expect((await user.signIn(USER)).status).toBe(200);
  const refreshTokens: Record<string, string> = {};
  for (const client of [sport, docs]) {
    const p = pkce();
    const issued = await redeem(w, client, (await codeFor(user, client, p)) ?? "", p);
    expect(issued.status).toBe(200);
    refreshTokens[client.clientId] = refreshTokenOf(await issued.json());
  }
  const receiver = new Receiver();
  const deferred: Array<Promise<unknown>> = [];
  const deps: LifecycleDeps = {
    db: w.db,
    env: w.env,
    signer: () => setSignerFromAuth(w.auth),
    defer: (work) => deferred.push(work),
    fetch: receiver.fetch,
    meta: META,
  };
  return {
    w,
    sport,
    docs,
    user,
    userId: userIdOf(w, USER),
    refreshTokens,
    receiver,
    deps,
    /** Waits for the first delivery attempts handed to waitUntil. */
    settle: () => Promise.all(deferred.splice(0)),
  };
}

describe("Security Event Tokens", () => {
  it("are signed with the id_token key, verify with /api/auth/jwks, and have the RISC shape", async () => {
    const { w, sport, userId } = await world();
    const signer = await setSignerFromAuth(w.auth);
    const claims = buildSecurityEvent({
      issuer: signer.issuer,
      clientId: sport.clientId,
      sub: userId,
      type: "account-purged",
    });

    const token = await signer.sign(claims);
    const { payload, protectedHeader } = await verifyAsApp(w, token, sport.clientId);

    const subject = { format: "iss_sub", iss: ISSUER, sub: userId };
    expect(protectedHeader).toMatchObject({ typ: SET_JWT_TYP, alg: "EdDSA" });
    expect(payload).toEqual({
      iss: ISSUER,
      aud: sport.clientId,
      jti: claims.jti,
      iat: claims.iat,
      sub_id: subject,
      events: { [riscEventUri("account-purged")]: { subject } },
    });
    // RFC 8417: no exp (retries keep verifying) and no top-level sub (never mistaken for an id_token).
    expect(payload).not.toHaveProperty("exp");
    expect(payload).not.toHaveProperty("sub");

    // Same key as the id_tokens the app already verifies.
    const p = pkce();
    const user = new Browser(w, mail);
    await user.signIn(USER);
    const issued: unknown = await (
      await redeem(w, sport, (await codeFor(user, sport, p)) ?? "", p)
    ).json();
    const idToken =
      typeof issued === "object" && issued !== null && "id_token" in issued
        ? String(issued.id_token)
        : "";
    expect(decodeProtectedHeader(idToken).kid).toBe(protectedHeader.kid);
  });

  it("refuses a token signed for another app (aud) or with another typ", async () => {
    const { w, sport, userId } = await world();
    const signer = await setSignerFromAuth(w.auth);
    const token = await signer.sign(
      buildSecurityEvent({
        issuer: signer.issuer,
        clientId: sport.clientId,
        sub: userId,
        type: "account-disabled",
      }),
    );
    await expect(verifyAsApp(w, token, "remy-docs")).rejects.toThrow();
    await expect(
      jwtVerify(token, createLocalJWKSet(await jwksOf(w)), { typ: "JWT" }),
    ).rejects.toThrow();
  });
});

describe("who is told", () => {
  it("only apps the person used, split by whether they registered an events URL", async () => {
    const { w, userId } = await world();

    expect(await appsThatKnow(w.db, userId)).toEqual([
      { clientId: "remy-docs", name: "Remy Docs", eventsUri: null },
      { clientId: "remy-sport", name: "Remy Sport", eventsUri: SPORT_EVENTS },
    ]);
  });

  it("still includes an app after the person was signed out everywhere (it still has their data)", async () => {
    const { w, userId } = await world();
    await revokeUserSessions(w.db, userId, ADMIN, META);
    expect(count(w, "SELECT COUNT(*) AS n FROM oauthRefreshToken WHERE userId = ?", userId)).toBe(
      0,
    );

    const apps = await appsThatKnow(w.db, userId);

    expect(apps.map((app) => app.clientId)).toEqual(["remy-docs", "remy-sport"]);
  });

  it("validates events URLs: https, or http only on localhost", () => {
    expect(validateEventsUri("https://sport.example/events")).toEqual({
      ok: true,
      uri: "https://sport.example/events",
    });
    expect(validateEventsUri("http://localhost:8787/events").ok).toBe(true);
    expect(validateEventsUri("http://sport.example/events").ok).toBe(false);
    expect(validateEventsUri("https://sport.example/events#x").ok).toBe(false);
    expect(validateEventsUri("https://user:pw@sport.example/events").ok).toBe(false);
    expect(validateEventsUri("net.ubuntusoftware.remy:/events").ok).toBe(false);
    expect(validateEventsUri("").ok).toBe(false);
  });

  it('saves an app\'s events URL from clients.register/update input: "" removes it; changes are audited', async () => {
    const { w } = await world();
    expect(parseEventsUriInput("  ")).toBeNull();
    expect(() => parseEventsUriInput("http://sport.example/events")).toThrow(/https/);
    const save = (eventsUri: string | null) =>
      saveClientEventsUri(
        w.db,
        { clientId: "remy-sport", name: "Remy Sport", eventsUri },
        ADMIN,
        META,
      );
    const before = auditRows(w, "client.updated").length;

    expect(await save("https://sport.example/events")).toBe("https://sport.example/events"); // unchanged
    expect(await save("https://sport.example/v2/events")).toBe("https://sport.example/v2/events");
    expect(await save(null)).toBeNull();

    expect(await getClientEventsUri(w.db, "remy-sport")).toBeNull();
    expect(
      auditRows(w, "client.updated")
        .slice(before)
        .map((row) => row.detail),
    ).toEqual([
      "Remy Sport: events URL set to https://sport.example/v2/events",
      "Remy Sport: events URL removed",
    ]);
  });
});

describe("users.disable / users.enable", () => {
  it("disables, signs out everywhere, tells only the apps the person used, and audits", async () => {
    const t = await world();

    const result = await disableUser(t.deps, { userId: t.userId, actorEmail: ADMIN });
    await t.settle();

    expect(result).toMatchObject({
      ok: true,
      email: USER,
      notified: [{ clientId: "remy-sport", name: "Remy Sport" }],
      noEventsUri: [{ clientId: "remy-docs", name: "Remy Docs" }],
    });
    expect(result.sessions).toBe(1);
    expect(result.refreshTokens).toBe(2);
    expect(await isUserDisabled(t.w.db, t.userId)).toBe(true);
    expect(count(t.w, "SELECT COUNT(*) AS n FROM session WHERE userId = ?", t.userId)).toBe(0);

    expect(t.receiver.received).toHaveLength(1);
    const [notice] = t.receiver.received;
    expect(notice.url).toBe(SPORT_EVENTS);
    expect(notice.contentType).toBe(SET_MEDIA_TYPE);
    const { payload } = await verifyAsApp(t.w, notice.token, "remy-sport");
    expect(eventTypesOf(payload)).toEqual([riscEventUri("account-disabled")]);

    const list = await listDeliveries(t.w.db);
    expect(list.deliveries).toMatchObject([
      { clientId: "remy-sport", event: "account-disabled", status: "delivered", attempts: 1 },
    ]);
    expect(auditRows(t.w, "user.disabled")).toEqual([
      {
        actorEmail: ADMIN,
        target: USER,
        detail: `Disabled ${USER} everywhere (id ${t.userId}); told 1 app (Remy Sport); 1 app has no events URL (Remy Docs)`,
      },
    ]);
  });

  it("refuses ADMIN_EMAILS (lockout protection) and an identity that is already disabled", async () => {
    const t = await world();
    const admin = new Browser(t.w, mail);
    await admin.signIn(ADMIN);

    const refusedAdmin = await rejection(
      disableUser(t.deps, { userId: userIdOf(t.w, ADMIN), actorEmail: ADMIN }),
    );
    expect(refusedAdmin.status).toBe(400);
    expect(refusedAdmin.message).toContain("ADMIN_EMAILS");

    await disableUser(t.deps, { userId: t.userId, actorEmail: ADMIN });
    const again = await rejection(disableUser(t.deps, { userId: t.userId, actorEmail: ADMIN }));
    expect(again).toEqual({ status: 400, message: `${USER} is already disabled.` });
    expect(
      (await rejection(disableUser(t.deps, { userId: "nope", actorEmail: ADMIN }))).status,
    ).toBe(404);
  });

  it("enables again and tells the apps (account-enabled)", async () => {
    const t = await world();
    await disableUser(t.deps, { userId: t.userId, actorEmail: ADMIN });
    await t.settle();

    const result = await enableUser(t.deps, { userId: t.userId, actorEmail: ADMIN });
    await t.settle();

    expect(result.notified).toEqual([{ clientId: "remy-sport", name: "Remy Sport" }]);
    expect(await isUserDisabled(t.w.db, t.userId)).toBe(false);
    const { payload } = await verifyAsApp(t.w, t.receiver.received[1].token, "remy-sport");
    expect(eventTypesOf(payload)).toEqual([riscEventUri("account-enabled")]);
    expect(
      (await rejection(enableUser(t.deps, { userId: t.userId, actorEmail: ADMIN }))).message,
    ).toBe(`${USER} is not disabled.`);
    // Signing in works again.
    expect((await new Browser(t.w, mail).signIn(USER)).status).toBe(200);
  });
});

describe("a disabled identity gets in nowhere (real src/auth.ts hooks)", () => {
  it("refuses email-code sign-in with account_disabled", async () => {
    const t = await world();
    await disableUser(t.deps, { userId: t.userId, actorEmail: ADMIN });

    const res = await new Browser(t.w, mail).signIn(USER);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: ACCOUNT_DISABLED_CODE,
      message: ACCOUNT_DISABLED_MESSAGE,
    });
    expect(count(t.w, "SELECT COUNT(*) AS n FROM session WHERE userId = ?", t.userId)).toBe(0);
    expect(auditRows(t.w, "auth.sign_in_blocked")).toEqual([
      { actorEmail: USER, target: "sign-in", detail: "Refused sign-in: this Remy ID is disabled" },
    ]);
    // Not also logged as a wrong code: the code was right, the identity is disabled.
    expect(auditRows(t.w, "auth.sign_in_failed")).toEqual([]);
  });

  it("gives a session left over from a race no code, and refuses codes and refresh tokens issued before", async () => {
    const t = await world();
    const p = pkce();
    const code = (await codeFor(t.user, t.sport, p)) ?? "";
    // Disabled behind the session's back (as if a sign-in raced users.disable).
    await markDisabled(t.w, t.userId);

    const authorize = await t.user.send(authorizePath(t.sport, pkce()));
    expect(authorize.status).toBe(302);
    const url = location(authorize);
    expect(`${url.origin}${url.pathname}`).toBe(t.sport.redirectUri);
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("error_description")).toBe(ACCOUNT_DISABLED_MESSAGE);
    expect(url.searchParams.has("code")).toBe(false);

    const redeemed = await redeem(t.w, t.sport, code, p);
    expect(redeemed.status).toBe(400);
    expect(await redeemed.json()).toMatchObject({ error: "invalid_grant" });

    const refreshed = await tokenRequest(t.w, t.docs, {
      grant_type: "refresh_token",
      refresh_token: t.refreshTokens["remy-docs"],
    });
    expect(refreshed.status).toBe(400);
    expect(await refreshed.json()).toMatchObject({
      error: "invalid_grant",
      error_description: ACCOUNT_DISABLED_MESSAGE,
    });
  });

  it("never locks out ADMIN_EMAILS, even with a disabled row", async () => {
    const t = await world();
    const admin = new Browser(t.w, mail);
    await admin.signIn(ADMIN);
    await markDisabled(t.w, userIdOf(t.w, ADMIN));

    expect((await new Browser(t.w, mail).signIn(ADMIN)).status).toBe(200);
  });

  it("records which apps learned who the person is when /oauth2/token redeems a code", async () => {
    const t = await world();

    const links = t.w.sqlite
      .prepare("SELECT clientId FROM user_client_link WHERE userId = ? ORDER BY clientId")
      .all(t.userId);

    expect(links).toEqual([{ clientId: "remy-docs" }, { clientId: "remy-sport" }]);
  });
});

describe("deleting an identity", () => {
  it("admin: only once disabled; removes the identity and its rows, keeps apps and audit, tells apps", async () => {
    const t = await world();
    // An app the person registered must survive (oauthClient.userId would cascade).
    t.w.sqlite
      .prepare("UPDATE oauthClient SET userId = ? WHERE clientId = ?")
      .run(t.userId, "never-used");

    const active = await rejection(
      deleteUserByAdmin(t.deps, { userId: t.userId, actorEmail: ADMIN }),
    );
    expect(active).toEqual({
      status: 400,
      message: `Disable ${USER} first — Disable is the reversible off switch; Delete is the cleanup.`,
    });

    await disableUser(t.deps, { userId: t.userId, actorEmail: ADMIN });
    await t.settle();
    const result = await deleteUserByAdmin(t.deps, { userId: t.userId, actorEmail: ADMIN });
    await t.settle();

    expect(result).toMatchObject({
      ok: true,
      email: USER,
      notified: [{ clientId: "remy-sport", name: "Remy Sport" }],
      noEventsUri: [{ clientId: "remy-docs", name: "Remy Docs" }],
    });
    for (const sql of [
      "SELECT COUNT(*) AS n FROM user WHERE id = ?",
      "SELECT COUNT(*) AS n FROM session WHERE userId = ?",
      "SELECT COUNT(*) AS n FROM account WHERE userId = ?",
      "SELECT COUNT(*) AS n FROM oauthAccessToken WHERE userId = ?",
      "SELECT COUNT(*) AS n FROM oauthRefreshToken WHERE userId = ?",
      "SELECT COUNT(*) AS n FROM oauthConsent WHERE userId = ?",
      "SELECT COUNT(*) AS n FROM user_client_link WHERE userId = ?",
      "SELECT COUNT(*) AS n FROM disabled_user WHERE userId = ?",
    ]) {
      expect(count(t.w, sql, t.userId), sql).toBe(0);
    }
    expect(count(t.w, "SELECT COUNT(*) AS n FROM oauthClient")).toBe(3);
    // Audit entries survive, with the email and id as text.
    expect(auditRows(t.w, "user.disabled")).toHaveLength(1);
    const [deleted] = auditRows(t.w, "user.deleted");
    expect(deleted).toMatchObject({ actorEmail: ADMIN, target: USER });
    expect(String(deleted.detail)).toContain(`(id ${t.userId})`);

    const purged = t.receiver.received.at(-1)?.token ?? "";
    const { payload } = await verifyAsApp(t.w, purged, "remy-sport");
    expect(eventTypesOf(payload)).toEqual([riscEventUri("account-purged")]);
    expect(payload.sub_id).toEqual({ format: "iss_sub", iss: ISSUER, sub: t.userId });
  });

  it("tells linked sign-in providers to revoke first (while the account rows exist); a failure doesn't block", async () => {
    const t = await world();
    const now = Date.now();
    t.w.sqlite
      .prepare(
        "INSERT INTO account (id, accountId, providerId, userId, refreshToken, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("acct-apple", "apple-sub", "apple", t.userId, "apple-refresh", now, now);
    const seen: Array<string> = [];
    const revokers: Array<ProviderRevoker> = [
      {
        provider: "apple",
        label: "Apple",
        revoke: async (db, userId) => {
          const row = await db
            .prepare("SELECT refreshToken FROM account WHERE userId = ? AND providerId = 'apple'")
            .bind(userId)
            .first<{ refreshToken: string }>();
          seen.push(`apple:${row?.refreshToken ?? "gone"}`);
          throw new Error("appleid.apple.com timed out");
        },
      },
      {
        provider: "google",
        label: "Google",
        revoke: async () => {
          seen.push("google"); // not linked: never called
        },
      },
    ];

    const result = await deleteOwnIdentity(
      { ...t.deps, providerRevokers: revokers },
      { userId: t.userId, confirm: USER, sessionCreatedAt: now },
    );

    expect(seen).toEqual(["apple:apple-refresh"]);
    expect(result.providers).toEqual([
      { provider: "apple", label: "Apple", ok: false, error: "appleid.apple.com timed out" },
    ]);
    expect(userIdOf(t.w, USER)).toBe("");
    expect(String(auditRows(t.w, "user.deleted").at(-1)?.detail)).toContain(
      "could not revoke Apple sign-in (appleid.apple.com timed out)",
    );
  });

  it("admin: refuses ADMIN_EMAILS", async () => {
    const t = await world();
    await new Browser(t.w, mail).signIn(ADMIN);

    const refused = await rejection(
      deleteUserByAdmin(t.deps, { userId: userIdOf(t.w, ADMIN), actorEmail: ADMIN }),
    );

    expect(refused.status).toBe(400);
    expect(refused.message).toContain("ADMIN_EMAILS");
  });

  it("self-service: typed email, a recent sign-in, and never the last staff account", async () => {
    const t = await world();
    const sessionCreatedAt = Date.now();

    expect(
      await rejection(
        deleteOwnIdentity(t.deps, { userId: t.userId, confirm: "delete", sessionCreatedAt }),
      ),
    ).toEqual({ status: 400, message: DELETE_CONFIRM_MISMATCH });
    expect(
      await rejection(
        deleteOwnIdentity(t.deps, {
          userId: t.userId,
          confirm: USER,
          sessionCreatedAt: sessionCreatedAt - 25 * 60 * 60 * 1000,
        }),
      ),
    ).toEqual({ status: 403, message: STALE_SIGN_IN_MESSAGE });

    // The only staff account can't delete itself; once a second one exists, it can.
    t.w.env.ADMIN_EMAILS = `${ADMIN},${ADMIN_2}`;
    await new Browser(t.w, mail).signIn(ADMIN);
    const adminId = userIdOf(t.w, ADMIN);
    expect(
      await rejection(
        deleteOwnIdentity(t.deps, { userId: adminId, confirm: ADMIN, sessionCreatedAt }),
      ),
    ).toEqual({ status: 400, message: LAST_STAFF_MESSAGE });
    await new Browser(t.w, mail).signIn(ADMIN_2);
    await deleteOwnIdentity(t.deps, { userId: adminId, confirm: ADMIN, sessionCreatedAt });
    expect(userIdOf(t.w, ADMIN)).toBe("");

    // A person deletes their own (active) identity: no disable needed.
    const result = await deleteOwnIdentity(t.deps, {
      userId: t.userId,
      confirm: ` ${USER.toUpperCase()} `,
      sessionCreatedAt,
    });
    await t.settle();
    expect(result.notified).toEqual([{ clientId: "remy-sport", name: "Remy Sport" }]);
    expect(userIdOf(t.w, USER)).toBe("");
    expect(auditRows(t.w, "user.deleted").at(-1)).toMatchObject({
      actorEmail: USER,
      target: USER,
    });
  });
});

describe("delivery and retries", () => {
  it("backs off 1m, 5m, 15m, 1h, 3h, 6h… and stops at 24h", () => {
    const created = 1_000_000;
    expect(
      RETRY_DELAYS_MS.map((_, i) => (nextAttemptAt(created, i + 1, created) ?? 0) - created),
    ).toEqual([...RETRY_DELAYS_MS]);
    const late = created + DELIVERY_RETRY_WINDOW_MS - 60_000;
    expect(nextAttemptAt(created, 9, late)).toBe(created + DELIVERY_RETRY_WINDOW_MS);
    expect(nextAttemptAt(created, 10, created + DELIVERY_RETRY_WINDOW_MS)).toBeNull();
  });

  it("retries a failed notice when it is due, then marks it delivered", async () => {
    const t = await world();
    t.receiver.statuses.push(500);
    const start = Date.now();

    await disableUser({ ...t.deps, now: start }, { userId: t.userId, actorEmail: ADMIN });
    await t.settle();
    const [failedOnce] = (await listDeliveries(t.w.db)).deliveries;
    expect(failedOnce).toMatchObject({ status: "pending", attempts: 1, lastStatus: 500 });
    expect(failedOnce.lastError).toBe("HTTP 500");

    // Not due yet: nothing is sent.
    const early = await deliverSecurityEvents(t.w.db, {
      now: (failedOnce.nextAttemptAt ?? 0) - 1,
      fetch: t.receiver.fetch,
    });
    expect(early.attempted).toBe(0);

    const due = await deliverSecurityEvents(t.w.db, {
      now: failedOnce.nextAttemptAt ?? 0,
      fetch: t.receiver.fetch,
    });
    expect(due).toEqual({ attempted: 1, delivered: 1, retrying: 0, failed: 0 });
    expect((await listDeliveries(t.w.db)).deliveries[0]).toMatchObject({
      status: "delivered",
      attempts: 2,
      lastError: null,
    });
    // The same SET both times (same jti), so the app can dedupe.
    expect(t.receiver.received[0].token).toBe(t.receiver.received[1].token);
  });

  it("gives up after 24 hours, marks the notice failed and audits it", async () => {
    const t = await world();
    const start = Date.now();
    await disableUser(
      { ...t.deps, now: start, fetch: down },
      { userId: t.userId, actorEmail: ADMIN },
    );
    await t.settle();

    const run = await deliverSecurityEvents(t.w.db, {
      now: start + DELIVERY_RETRY_WINDOW_MS,
      fetch: down,
    });

    expect(run).toEqual({ attempted: 1, delivered: 0, retrying: 0, failed: 1 });
    const list = await listDeliveries(t.w.db, { status: "failed" });
    expect(list.deliveries).toMatchObject([
      { status: "failed", attempts: 2, lastError: "TypeError: fetch failed", nextAttemptAt: null },
    ]);
    expect(list.summary.failed).toBe(1);
    expect(auditRows(t.w, DELIVERY_FAILED_ACTION)).toEqual([
      {
        actorEmail: null,
        target: "remy-sport",
        detail: `Gave up telling Remy Sport that ${USER} was disabled after 2 attempts in 24h: TypeError: fetch failed`,
      },
    ]);
  });

  it("supersedes an undelivered older notice about the same person for the same app", async () => {
    const t = await world();
    t.receiver.statuses.push(503);
    await disableUser(t.deps, { userId: t.userId, actorEmail: ADMIN });
    await t.settle();

    await enableUser(t.deps, { userId: t.userId, actorEmail: ADMIN });
    await t.settle();

    const { deliveries } = await listDeliveries(t.w.db);
    expect(deliveries.map((d) => [d.event, d.status])).toEqual([
      ["account-enabled", "delivered"],
      ["account-disabled", "superseded"],
    ]);
    // A later retry run sends nothing more.
    expect((await deliverSecurityEvents(t.w.db, { now: Date.now() + 3_600_000 })).attempted).toBe(
      0,
    );
  });

  it("never sends one notice twice at once (claims are leased)", async () => {
    const t = await world();
    const signer = await setSignerFromAuth(t.w.auth);
    const prepared = await prepareNotices(async () => signer, {
      event: "account-disabled",
      userId: t.userId,
      email: USER,
      apps: await appsThatKnow(t.w.db, t.userId),
    });
    await queueNotices(t.w.db, prepared);

    const runs = await Promise.all([
      deliverSecurityEvents(t.w.db, { fetch: t.receiver.fetch }),
      deliverSecurityEvents(t.w.db, { fetch: t.receiver.fetch }),
    ]);

    expect(runs.map((r) => r.attempted).sort((a, b) => a - b)).toEqual([0, 1]);
    expect(t.receiver.received).toHaveLength(1);
  });

  it("keeps retrying, then fails, when the app removed its events URL", async () => {
    const t = await world();
    t.receiver.statuses.push(500);
    const start = Date.now();
    await disableUser({ ...t.deps, now: start }, { userId: t.userId, actorEmail: ADMIN });
    await t.settle();
    await setClientEventsUri(t.w.db, "remy-sport", null);

    await deliverSecurityEvents(t.w.db, { now: start + 60_000, fetch: t.receiver.fetch });

    expect((await listDeliveries(t.w.db)).deliveries[0]).toMatchObject({
      status: "pending",
      attempts: 2,
      lastError: "The app has no events URL registered",
    });
  });
});
