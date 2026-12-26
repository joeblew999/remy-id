// A new address by code (account.email.change.start / .confirm, src/lib/email-change.ts) through
// the REAL src/auth.ts (Better Auth's emailOTP change-email, called server side) on Void's local
// D1, with the mail Cloudflare would send captured by void/email/testing (Mailbox).
import { call } from "@orpc/server";
import { base64url } from "jose";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { accountAuthPort } from "../server/app/account-auth";
import { router } from "../server/app/router";
import type { RpcContext } from "../server/app/rpc";
import { refusalReason } from "../server/lib/account/account-refusal";
import { AUTH_LIMITERS } from "../server/lib/auth/auth-rate-limits";
import type { AuthLimiterEnv } from "../server/lib/auth/auth-rate-limits";
import { findUser, purgeIdentity } from "../server/lib/account/identity-lifecycle";
import { setClientEventsUri } from "../server/lib/auth/security-events";
import { securityEventUri } from "../server/lib/auth/security-event-types";
import { setEmailOtpEnabled } from "../server/lib/setup/settings";
import { exec, row, rows, setupTestEnv } from "./_env";
import {
  BASE,
  Browser,
  Mailbox,
  authWorld,
  codeFor,
  insertClient,
  pkce,
  redeem,
} from "./auth-harness";
import type { AuthWorld } from "./auth-harness";

const ADMIN = "admin@remy-id.test";
const PERSON = "somchai@example.com";
const NEW = "somchai.new@example.com";
const OTHER = "other@example.com";
const SPORT_EVENTS = "https://sport.example/events";
const HOUR = 3_600_000;

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());

const realFetch = globalThis.fetch;
/** SETs the apps' events URLs received. */
let events: Array<{ url: string; token: string }> = [];

beforeEach(() => {
  mail.clear();
  events = [];
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : "href" in input ? input.href : input.url;
    if (url.startsWith("https://sport.example/")) {
      events.push({ url, token: typeof init?.body === "string" ? init.body : "" });
      return new Response(null, { status: 202 });
    }
    throw new Error(`test: refusing to fetch ${url}`);
  };
  globalThis.fetch = Object.assign(fake, { preconnect: realFetch.preconnect });
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function cookieHeader(browser: Browser): string {
  return [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** What /api/rpc builds for this browser's session; `env` adds Worker bindings (the limiters). */
async function rpcContext(
  w: AuthWorld,
  browser: Browser,
  env: AuthLimiterEnv = {},
): Promise<RpcContext> {
  const headers = new Headers({ origin: BASE, cookie: cookieHeader(browser) });
  const session = await w.auth.api.getSession({ headers });
  if (!session) {
    throw new Error("not signed in");
  }
  return {
    credential: {
      kind: "session",
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name ?? null,
        emailVerified: session.user.emailVerified,
      },
      sessionId: session.session.id,
    },
    env: { ...w.env, ...env },
    request: new Request(`${BASE}/api/rpc/account`, { method: "POST", headers }),
    auth: w.auth,
    account: accountAuthPort(w.auth, headers, (cookie) => {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      browser.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }),
  };
}

async function signedIn(w: AuthWorld, email: string): Promise<Browser> {
  const browser = new Browser(w, mail);
  expect((await browser.signIn(email)).status).toBe(200);
  return browser;
}

function start(w: AuthWorld, browser: Browser, email: string, env?: AuthLimiterEnv) {
  return w.run(async () =>
    call(
      router.account.email.change.start,
      { email },
      { context: await rpcContext(w, browser, env) },
    ),
  );
}

function confirm(w: AuthWorld, browser: Browser, email: string, code: string) {
  return w.run(async () =>
    call(
      router.account.email.change.confirm,
      { email, code },
      { context: await rpcContext(w, browser) },
    ),
  );
}

/** The 6-digit code in the newest email to `to`, or "". */
function codeSentTo(to: string): string {
  const sent = mail.sent.filter((m) => m.to === to);
  return /\b\d{6}\b/.exec(sent.at(-1)?.text ?? "")?.[0] ?? "";
}

/** The refusal's reason (data.reason) and oRPC code. */
async function refusal(
  promise: Promise<unknown>,
): Promise<{ reason: string | null; code: string }> {
  try {
    await promise;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    return { reason: refusalReason(error), code };
  }
  throw new Error("expected a refusal");
}

async function userIdOf(w: AuthWorld, email: string): Promise<string> {
  const found = await row(w.db, "SELECT id FROM user WHERE email = ?", email);
  return found ? String(found.id) : "";
}

async function audits(w: AuthWorld, action: string): Promise<Array<string>> {
  return (
    await rows(w.db, "SELECT detail FROM audit_log WHERE action = ? ORDER BY rowid", action)
  ).map((found) => String(found.detail));
}

describe("account.email.change", () => {
  it("sends a code to the new address; the code moves the account there and both addresses are told", async () => {
    const w = await authWorld(fx, ADMIN);
    const sport = await insertClient(w.db, "remy-sport", { name: "Remy Sport" });
    await setClientEventsUri("remy-sport", SPORT_EVENTS);
    const browser = await signedIn(w, PERSON);
    const userId = await userIdOf(w, PERSON);
    // Remy Sport knows the person, so it is told about the new address.
    const p = pkce();
    expect((await redeem(w, sport, (await codeFor(browser, sport, p)) ?? "", p)).status).toBe(200);
    mail.clear();

    expect(await start(w, browser, ` ${NEW.toUpperCase()} `)).toEqual({
      ok: true,
      sentTo: NEW,
      delayed: false,
    });
    const [codeMail] = mail.sent;
    expect(codeMail.to).toBe(NEW);
    expect(codeMail.text).toContain("confirm this email address for your Remy ID account");
    const code = codeSentTo(NEW);
    expect(code).toMatch(/^\d{6}$/);
    expect(await audits(w, "account.email_change_started")).toEqual([
      `${PERSON} asked to change to ${NEW}: a code was sent there`,
    ]);
    // Nothing changes until the code comes back.
    expect(await userIdOf(w, PERSON)).toBe(userId);

    mail.clear();
    const done = await confirm(w, browser, NEW, code);
    expect(done).toMatchObject({
      ok: true,
      email: NEW,
      previousEmail: PERSON,
      notified: [{ clientId: "remy-sport", name: "Remy Sport" }],
    });
    expect(await userIdOf(w, NEW)).toBe(userId);
    expect(await userIdOf(w, PERSON)).toBe("");
    const user = await row(w.db, "SELECT emailVerified FROM user WHERE id = ?", userId);
    expect(Number(user?.emailVerified)).toBe(1);
    // The apps that know the person get identifier-changed.
    expect(events).toHaveLength(1);
    const payload = JSON.parse(
      new TextDecoder().decode(base64url.decode(events[0].token.split(".")[1] ?? "")),
    );
    expect(Object.keys(payload.events)).toEqual([securityEventUri("identifier-changed")]);
    // Both addresses are told, the old one first.
    await w.run(
      () =>
        new Promise((resolve) => {
          setTimeout(resolve, 10);
        }),
    );
    expect(mail.sent.map((m) => m.to)).toEqual([PERSON, NEW]);
    expect(mail.sent[0].subject).toBe("The email address of your Remy ID account was changed");
    expect(await audits(w, "account.email_changed")).toHaveLength(1);

    // The session still works, with the new address; the new address's codes sign in to the
    // same Remy ID and the old address's create a new one.
    const again = await signedIn(w, NEW);
    expect(cookieHeader(again)).not.toBe("");
    expect(await userIdOf(w, NEW)).toBe(userId);
    const session = await w.auth.api.getSession({
      headers: new Headers({ origin: BASE, cookie: cookieHeader(browser) }),
    });
    expect(session?.user.email).toBe(NEW);
  });

  it("answers the same for an address another Remy ID has, sends nothing there, and audits it for staff", async () => {
    const w = await authWorld(fx, ADMIN);
    await signedIn(w, OTHER);
    const browser = await signedIn(w, PERSON);
    mail.clear();

    expect(await start(w, browser, OTHER)).toEqual({ ok: true, sentTo: OTHER, delayed: false });
    expect(mail.sent).toEqual([]);
    const [detail] = await audits(w, "account.email_change_started");
    expect(detail).toContain(`${OTHER}, which is another Remy ID`);
    // No code exists, so none can be confirmed.
    expect(await refusal(confirm(w, browser, OTHER, "123456"))).toEqual({
      reason: "invalid_code",
      code: "BAD_REQUEST",
    });
    expect(await userIdOf(w, PERSON)).not.toBe("");
  });

  it("says so when another Remy ID took the address after its code was sent", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    await start(w, browser, NEW);
    const code = codeSentTo(NEW);
    await signedIn(w, NEW);
    expect(await refusal(confirm(w, browser, NEW, code))).toEqual({
      reason: "taken",
      code: "BAD_REQUEST",
    });
  });

  it("refuses a wrong code, then too many tries", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    await start(w, browser, NEW);
    const code = codeSentTo(NEW);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await refusal(confirm(w, browser, NEW, wrong))).toEqual({
        reason: "invalid_code",
        code: "BAD_REQUEST",
      });
    }
    expect((await refusal(confirm(w, browser, NEW, code))).reason).toMatch(
      /^(?:too_many_attempts|invalid_code)$/,
    );
    expect(await userIdOf(w, PERSON)).not.toBe("");
  });

  it("refuses a stale sign-in, the current address and staff addresses on either side", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    expect(await refusal(start(w, browser, PERSON))).toEqual({
      reason: "current",
      code: "BAD_REQUEST",
    });
    expect(await refusal(start(w, browser, ADMIN))).toEqual({
      reason: "staff",
      code: "BAD_REQUEST",
    });
    const admin = await signedIn(w, ADMIN);
    expect(await refusal(start(w, admin, NEW))).toEqual({ reason: "staff", code: "BAD_REQUEST" });

    await exec(
      w.db,
      "UPDATE session SET createdAt = ? WHERE userId = ?",
      Date.now() - 25 * HOUR,
      await userIdOf(w, PERSON),
    );
    expect(await refusal(start(w, browser, NEW))).toEqual({
      reason: "stale_sign_in",
      code: "FORBIDDEN",
    });
    expect(mail.sent.filter((m) => m.to === NEW)).toEqual([]);
  });

  it("shares the sign-in codes' rate limits and stops when email codes are off", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    const keys: Array<string> = [];
    const refuse: AuthLimiterEnv = {
      [AUTH_LIMITERS.codeSendEmail.name]: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: false };
        },
      },
    };
    expect(await refusal(start(w, browser, NEW, refuse))).toEqual({
      reason: "rate_limited",
      code: "TOO_MANY_REQUESTS",
    });
    expect(keys).toContain(`change-email-target:${NEW}`);
    expect(keys).not.toContain(`email:${NEW}`);

    await setEmailOtpEnabled(false, ADMIN, { ip: null, country: null, userAgent: null });
    expect(await refusal(start(w, browser, NEW))).toEqual({
      reason: "codes_off",
      code: "FORBIDDEN",
    });
    expect(mail.sent.filter((m) => m.to === NEW)).toEqual([]);
  });

  it("deleting the account removes a pending code for a new address", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    const userId = await userIdOf(w, PERSON);
    await start(w, browser, NEW);
    const pending = `change-email-otp-${userId}:${NEW}`;
    expect(
      await rows(w.db, "SELECT id FROM verification WHERE identifier = ?", pending),
    ).toHaveLength(1);
    await w.run(async () => purgeIdentity(await findUser(userId)));
    expect(await rows(w.db, "SELECT id FROM verification WHERE identifier = ?", pending)).toEqual(
      [],
    );
  });
});
