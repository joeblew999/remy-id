// Staff-only OAuth clients (production: remy-workforce, remy-id-mcp) must never give a non-staff
// user a code or tokens. These tests run remy-id's REAL Better Auth config (src/auth.ts, with its
// hooks, emailOTP, jwt and oauth-provider options) over Void's local D1 (tests/auth-harness.ts),
// and drive it over HTTP like a browser and an app would: sign in with an email code, authorize,
// consent, redeem the code, refresh. The first test is the bug that shipped: someone already
// signed in (the usual case) got a code, because the old gate read the session before Better Auth
// had loaded it.
import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  STAFF_ONLY_DENIED_ACTION,
  STAFF_ONLY_MESSAGE,
  storedTokenHash,
} from "../src/lib/staff-gate";
import {
  BASE,
  Browser,
  ISSUER,
  Mailbox,
  authWorld,
  authorizePath as harnessAuthorizePath,
  insertClient,
  location,
  pkce,
  redeem,
  tokenRequest,
} from "./auth-harness";
import type { AuthWorld, Client, Pkce } from "./auth-harness";
import { exec, row, rows, setupTestEnv } from "./_env";

const STAFF = "admin@remy-id.test";
const USER = "user@remy-id.test";

const fx = setupTestEnv({ ADMIN_EMAILS: STAFF });
const mail = new Mailbox();
afterAll(() => mail.dispose());

/** One remy-id with three apps; ADMIN_EMAILS lives in `env` and can change between requests. */
async function world() {
  const w = await authWorld(fx, STAFF);
  return {
    ...w,
    staffApp: await insertClient(w.db, "staff-app", { staffOnly: true, skipConsent: true }),
    openApp: await insertClient(w.db, "open-app", { staffOnly: false, skipConsent: true }),
    staffConsentApp: await insertClient(w.db, "staff-consent-app", {
      staffOnly: true,
      skipConsent: false,
    }),
  };
}

type World = AuthWorld & { staffApp: Client; openApp: Client; staffConsentApp: Client };

/** Email-code sign-in as the /sign-in page does it (with the signed OAuth query, if any). */
async function signIn(browser: Browser, email: string, oauthQuery?: string): Promise<Response> {
  browser.mail.clear();
  const sent = await browser.postJson("/email-otp/send-verification-otp", {
    email,
    type: "sign-in",
  });
  expect(sent.status).toBe(200);
  const otp = /\d{6}/.exec(browser.mail.sent.find((m) => m.to === email)?.text ?? "")?.[0] ?? "";
  expect(otp).toMatch(/^\d{6}$/);
  return browser.postJson("/sign-in/email-otp", {
    email,
    otp,
    ...(oauthQuery ? { oauth_query: oauthQuery } : null),
  });
}

/** The harness's authorize path, with `extra` query values set (prompt, a different redirect_uri…). */
function authorizePath(client: Client, p: Pkce, extra: Record<string, string> = {}): string {
  const url = new URL(harnessAuthorizePath(client, p), BASE);
  for (const [name, value] of Object.entries(extra)) {
    url.searchParams.set(name, value);
  }
  return `${url.pathname}${url.search}`;
}

async function signedInBrowser(w: World, email: string): Promise<Browser> {
  const browser = new Browser(w, mail);
  expect((await signIn(browser, email)).status).toBe(200);
  return browser;
}

/** A code for `client` from a browser that is already signed in (skip-consent clients). */
async function codeFor(browser: Browser, client: Client, p: Pkce): Promise<string> {
  const res = await browser.send(authorizePath(client, p));
  expect(res.status).toBe(302);
  const code = location(res).searchParams.get("code");
  expect(code).toBeTruthy();
  return code ?? "";
}

function deniedAudits(w: World) {
  return rows(
    w.db,
    "SELECT actorEmail, target, detail FROM audit_log WHERE action = ? ORDER BY rowid",
    STAFF_ONLY_DENIED_ACTION,
  );
}

async function authorizationCodesIssued(w: World): Promise<number> {
  return (await rows(w.db, "SELECT value FROM verification")).filter((r) =>
    String(r.value).includes('"type":"authorization_code"'),
  ).length;
}

function expectAccessDenied(url: URL, client: Client): void {
  expect(`${url.origin}${url.pathname}`).toBe(client.redirectUri);
  expect(url.searchParams.get("error")).toBe("access_denied");
  expect(url.searchParams.get("error_description")).toBe(STAFF_ONLY_MESSAGE);
  expect(url.searchParams.get("state")).toBe("state-123");
  expect(url.searchParams.get("iss")).toBe(ISSUER);
  expect(url.searchParams.has("code")).toBe(false);
}

describe("staff-only clients at /oauth2/authorize (real src/auth.ts config)", () => {
  it("sends a signed-in non-staff user back with access_denied, not a code (the shipped bug)", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);

    const res = await user.send(authorizePath(w.staffApp, pkce()));

    expect(res.status).toBe(302);
    expectAccessDenied(location(res), w.staffApp);
    expect(await authorizationCodesIssued(w)).toBe(0);
    expect(await deniedAudits(w)).toEqual([
      {
        actorEmail: USER,
        target: "staff-app",
        detail: "Blocked non-staff access to staff-only OAuth client",
      },
    ]);
  });

  it("does the same for prompt=none (silent sign-in)", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);

    const res = await user.send(authorizePath(w.staffApp, pkce(), { prompt: "none" }));

    expect(res.status).toBe(302);
    expectAccessDenied(location(res), w.staffApp);
    expect(await authorizationCodesIssued(w)).toBe(0);
  });

  it("sends a non-staff user back with access_denied right after a fresh sign-in", async () => {
    const w = await world();
    const browser = new Browser(w, mail);
    const toSignIn = await browser.send(authorizePath(w.staffApp, pkce()));
    expect(toSignIn.status).toBe(302);
    expect(location(toSignIn).pathname).toBe("/sign-in");

    const res = await signIn(browser, USER, location(toSignIn).search.slice(1));

    // The /sign-in page's fetch gets JSON; the oauth-provider client then navigates to `url`.
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ redirect: true });
    const url = typeof body === "object" && body !== null && "url" in body ? String(body.url) : "";
    expectAccessDenied(new URL(url), w.staffApp);
    expect(await authorizationCodesIssued(w)).toBe(0);
    expect(await deniedAudits(w)).toHaveLength(1);
  });

  it("gives staff a code after a fresh sign-in, and when already signed in", async () => {
    const w = await world();
    const browser = new Browser(w, mail);
    const toSignIn = await browser.send(authorizePath(w.staffApp, pkce()));
    const res = await signIn(browser, STAFF, location(toSignIn).search.slice(1));
    const body: unknown = await res.json();
    const url = typeof body === "object" && body !== null && "url" in body ? String(body.url) : "";
    expect(new URL(url).searchParams.get("code")).toBeTruthy();

    const p = pkce();
    const tokens = await redeem(w, w.staffApp, await codeFor(browser, w.staffApp, p), p);
    expect(tokens.status).toBe(200);
    expect(await deniedAudits(w)).toHaveLength(0);
  });

  it("leaves open clients alone: a non-staff user gets a code and tokens", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);
    const p = pkce();

    const tokens = await redeem(w, w.openApp, await codeFor(user, w.openApp, p), p);

    expect(tokens.status).toBe(200);
    expect(await deniedAudits(w)).toHaveLength(0);
  });

  it("never shows a non-staff user the consent screen, and refuses a consent they post anyway", async () => {
    const w = await world();
    // Staff: authorize → consent screen → accept → code.
    const staff = await signedInBrowser(w, STAFF);
    const toConsent = await staff.send(authorizePath(w.staffConsentApp, pkce()));
    expect(toConsent.status).toBe(302);
    expect(location(toConsent).pathname).toBe("/consent");
    const signedQuery = location(toConsent).search.slice(1);
    const accepted = await staff.postJson("/oauth2/consent", {
      accept: true,
      oauth_query: signedQuery,
    });
    expect(accepted.status).toBe(200);
    const acceptedBody: unknown = await accepted.json();
    const acceptedUrl =
      typeof acceptedBody === "object" && acceptedBody !== null && "url" in acceptedBody
        ? String(acceptedBody.url)
        : "";
    expect(new URL(acceptedUrl).searchParams.get("code")).toBeTruthy();
    const codesForStaff = await authorizationCodesIssued(w);

    // Non-staff: straight back to the app, no consent screen.
    const user = await signedInBrowser(w, USER);
    const res = await user.send(authorizePath(w.staffConsentApp, pkce()));
    expect(res.status).toBe(302);
    expectAccessDenied(location(res), w.staffConsentApp);

    // Non-staff posting the (still valid) signed consent query: refused, no code.
    const posted = await user.postJson("/oauth2/consent", {
      accept: true,
      oauth_query: signedQuery,
    });
    expect(posted.status).toBe(200);
    const postedBody: unknown = await posted.json();
    const postedUrl =
      typeof postedBody === "object" && postedBody !== null && "url" in postedBody
        ? String(postedBody.url)
        : "";
    expectAccessDenied(new URL(postedUrl), w.staffConsentApp);
    expect(await authorizationCodesIssued(w)).toBe(codesForStaff);
    expect(await deniedAudits(w)).toHaveLength(2);
  });

  it("does not redirect to a redirect_uri the client never registered", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);

    const res = await user.send(
      authorizePath(w.staffApp, pkce(), { redirect_uri: "https://evil.example/callback" }),
    );

    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    expect(await authorizationCodesIssued(w)).toBe(0);
  });

  it("fails closed: if the policy table can't be read, every client counts as staff-only", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);
    await exec(w.db, "DROP TABLE client_policy");

    const res = await user.send(authorizePath(w.openApp, pkce()));

    expectAccessDenied(location(res), w.openApp);
  });
});

describe("staff-only clients at /oauth2/token (real src/auth.ts config)", () => {
  it("refuses to refresh once the user is no longer in ADMIN_EMAILS", async () => {
    const w = await world();
    const staff = await signedInBrowser(w, STAFF);
    const p = pkce();
    const issued = await redeem(w, w.staffApp, await codeFor(staff, w.staffApp, p), p);
    expect(issued.status).toBe(200);
    const { refresh_token: refreshToken } = z_tokens(await issued.json());

    // Still staff: refresh works (and rotates).
    const refreshed = await tokenRequest(w, w.staffApp, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    expect(refreshed.status).toBe(200);
    const { refresh_token: rotated } = z_tokens(await refreshed.json());

    w.env.ADMIN_EMAILS = "someone-else@remy-id.test";
    const refused = await tokenRequest(w, w.staffApp, {
      grant_type: "refresh_token",
      refresh_token: rotated,
    });

    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: "invalid_grant",
      error_description: STAFF_ONLY_MESSAGE,
    });
    expect(await deniedAudits(w)).toEqual([
      {
        actorEmail: STAFF,
        target: "staff-app",
        detail: "Refused to refresh tokens: user is not staff, client is staff-only",
      },
    ]);
  });

  it("refuses to redeem a code issued before the user lost staff", async () => {
    const w = await world();
    const staff = await signedInBrowser(w, STAFF);
    const p = pkce();
    const code = await codeFor(staff, w.staffApp, p);

    w.env.ADMIN_EMAILS = "";
    const refused = await redeem(w, w.staffApp, code, p);

    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_grant" });
    expect(await deniedAudits(w)).toHaveLength(1);
  });

  it("keeps refreshing on open clients for non-staff users", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);
    const p = pkce();
    const issued = await redeem(w, w.openApp, await codeFor(user, w.openApp, p), p);
    const { refresh_token: refreshToken } = z_tokens(await issued.json());

    const refreshed = await tokenRequest(w, w.openApp, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });

    expect(refreshed.status).toBe(200);
  });

  it("hashes refresh tokens exactly like @better-auth/oauth-provider stores them", async () => {
    const w = await world();
    const user = await signedInBrowser(w, USER);
    const p = pkce();
    const issued = await redeem(w, w.openApp, await codeFor(user, w.openApp, p), p);
    const { refresh_token: refreshToken } = z_tokens(await issued.json());

    const stored = await row(
      w.db,
      "SELECT clientId FROM oauthRefreshToken WHERE token = ?",
      await storedTokenHash(refreshToken),
    );

    expect(stored).toEqual({ clientId: "open-app" });
  });
});

/** The token response fields these tests read. */
function z_tokens(body: unknown): { refresh_token: string } {
  const token =
    typeof body === "object" && body !== null && "refresh_token" in body
      ? String(body.refresh_token)
      : "";
  expect(token).not.toBe("");
  return { refresh_token: token };
}
