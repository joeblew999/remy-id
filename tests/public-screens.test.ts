// The screens a person meets that aren't a page of their own, over HTTP through the built Worker
// (Void's guide/testing.md "Test a built app"; `bun run test` builds first): the not-found and error
// pages (server/pages/_not-found.tsx, _error.tsx) in the person's language, the staff-only 403 as a
// page (server/middleware/02.page-gate.ts), a title on every page's tab, the app's registered name on
// /sign-in and /consent, and readable sign-in errors (server/lib/sign-in-errors.ts).
//
// As in tests/http.test.ts, requests go to https://remy-id.test so the Worker sees a deployed Remy
// ID, and a signed-in person is a user and session row plus Better Auth's signed session cookie.
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp } from "void/testing";
import type { TestApp } from "void/testing";
import { toBase64 } from "./_bytes";

const ORIGIN = "https://remy-id.test";
const SECRET = "remy-id-public-screens-secret-0123456789abcdefghij";
const STAFF = "staff@remy-id.test";
const SESSION_COOKIE = "__Secure-better-auth.session_token";
const WEEK = 7 * 24 * 60 * 60 * 1000;

let app: TestApp;

beforeAll(async () => {
  app = await createTestApp({ vars: { BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: STAFF } });
});

afterAll(async () => {
  await app?.dispose();
});

function at(path: string): string {
  return `${ORIGIN}${path}`;
}

function isD1(value: unknown): value is D1Database {
  return typeof value === "object" && value !== null && "prepare" in value && "batch" in value;
}

function workerDb(): D1Database {
  const db: unknown = app.env.DB;
  if (!isD1(db)) {
    throw new Error("the built Worker has no D1 binding named DB");
  }
  return db;
}

function errorLogs(): string {
  return app.logs
    .filter((log) => log.level === "error")
    .map((log) => log.message)
    .join("\n");
}

/** Better Auth's signed cookie value: `<value>.<base64 HMAC-SHA256(secret, value)>`, URL-encoded. */
async function signedCookieValue(value: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return encodeURIComponent(`${value}.${toBase64(signature)}`);
}

/** A person signed in: a user (once per email) and a session row, and the cookie header. */
async function signedIn(email: string): Promise<string> {
  const db = workerDb();
  const token = crypto.randomUUID().replaceAll("-", "");
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT (email) DO NOTHING",
      )
      .bind(`user-${crypto.randomUUID()}`, email.split("@")[0] ?? email, email, now, now),
    db
      .prepare(
        "INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES (?, ?, (SELECT id FROM user WHERE email = ?), ?, ?, ?)",
      )
      .bind(`session-${crypto.randomUUID()}`, token, email, now + WEEK, now, now),
  ]);
  return `${SESSION_COOKIE}=${await signedCookieValue(token)}`;
}

/** A public web app registered with a name, as `clients.register` stores it. */
async function registerApp(clientId: string, name: string): Promise<string> {
  const redirectUri = `https://${clientId}.example/callback`;
  const now = Date.now();
  await workerDb()
    .prepare(
      `INSERT INTO oauthClient (
        id, clientId, disabled, skipConsent, enableEndSession, scopes, createdAt, updatedAt, name,
        redirectUris, tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes,
        requirePKCE
      ) VALUES (?, ?, 0, 0, 1, '["openid","profile","email"]', ?, ?, ?, ?, 'none', 'web',
        '["authorization_code"]', '["code"]', 1)`,
    )
    .bind(crypto.randomUUID(), clientId, now, now, name, JSON.stringify([redirectUri]))
    .run();
  return redirectUri;
}

/** The page's `<title>`, its entities decoded. */
function titleOf(html: string): string {
  return decode(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "");
}

/** The text of the sign-in page's alert, its tags dropped and entities decoded. */
function alertOf(html: string): string {
  const alert = /<p role="alert"[^>]*>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "";
  return decode(alert.replaceAll(/<[^>]+>/g, "").replaceAll("<!-- -->", ""));
}

/** The visible words of a page: the body without scripts and tags, entities decoded. */
function wordsOf(html: string): string {
  const body = /<body[^>]*>([\s\S]*)<\/body>/.exec(html)?.[1] ?? html;
  return decode(
    body
      .replaceAll(/<script[\s\S]*?<\/script>/g, " ")
      // A value set apart in a sentence (an app's name, an address) stays inside the sentence.
      .replaceAll(/<\/?bdi[^>]*>|<!-- -->/g, "")
      .replaceAll(/<[^>]+>/g, " ")
      .replaceAll(/\s+/g, " "),
  );
}

function decode(text: string): string {
  return text
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

describe("the not-found page (server/pages/_not-found.tsx)", () => {
  it("an unknown address answers 404 with the site's page, a title and a way home", async () => {
    const response = await app.fetch(at("/does-not-exist"), { redirect: "manual" });
    expect(response.status, errorLogs()).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(titleOf(html)).toBe("We can't find that page · Remy ID");
    expect(wordsOf(html)).toContain("The link may be out of date, or the page may have moved.");
    // The site's layout (its header) and the ways back.
    expect(wordsOf(html)).toContain("Remy ID");
    expect(html).toMatch(/<a [^>]*href="\/"[^>]*>Go to the home page<\/a>/);
    expect(html).toMatch(/<a [^>]*href="\/account"/);
  });

  it("is in the person's language, though no middleware covers the address", async () => {
    const response = await app.fetch(at("/no-such-page"), {
      headers: { "accept-language": "th-TH,th;q=0.9" },
      redirect: "manual",
    });
    expect(response.status, errorLogs()).toBe(404);
    const html = await response.text();
    expect(html).toMatch(/<html[^>]* lang="th"/);
    expect(titleOf(html)).toBe("ไม่พบหน้านี้ · Remy ID");
    expect(wordsOf(html)).toContain("ไปที่หน้าแรก");
  });

  it("reads right to left in Arabic", async () => {
    const response = await app.fetch(at("/missing"), {
      headers: { "accept-language": "ar" },
      redirect: "manual",
    });
    expect(await response.text()).toMatch(/<html[^>]* lang="ar"[^>]* dir="rtl"/);
  });
});

describe("the staff-only page (server/middleware/02.page-gate.ts, src/pages/_error.tsx)", () => {
  it("someone signed in who isn't staff gets a 403 page with a way to their account", async () => {
    const cookie = await signedIn("not-staff@remy-id.test");
    const response = await app.fetch(at("/admin/clients"), {
      headers: { cookie },
      redirect: "manual",
    });
    expect(response.status, errorLogs()).toBe(403);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(titleOf(html)).toBe("This area is for staff · Remy ID");
    const words = wordsOf(html);
    expect(words).toContain("Your account doesn't have access to this page.");
    expect(html).toMatch(/<a [^>]*href="\/account"[^>]*>Go to your account<\/a>/);
    // No internal names, and no Admin link in the header for someone who isn't staff.
    expect(html).not.toContain("ADMIN_EMAILS");
    expect(html).not.toMatch(/<a [^>]*href="\/admin\/setup"/);
  });

  it("is in the person's language, though the staff pages are English", async () => {
    const cookie = await signedIn("nicht-staff@remy-id.test");
    const response = await app.fetch(at("/admin/users"), {
      headers: { cookie, "accept-language": "de" },
      redirect: "manual",
    });
    expect(response.status, errorLogs()).toBe(403);
    const html = await response.text();
    expect(html).toMatch(/<html[^>]* lang="de"/);
    expect(titleOf(html)).toBe("Dieser Bereich ist nur für Mitarbeitende · Remy ID");
    expect(wordsOf(html)).toContain("Zu deinem Konto");
  });

  it("staff still get the staff page, in English", async () => {
    const cookie = await signedIn(STAFF);
    const response = await app.fetch(at("/admin/clients"), {
      headers: { cookie, "accept-language": "de" },
      redirect: "manual",
    });
    expect(response.status, errorLogs()).toBe(200);
    const html = await response.text();
    expect(html).toMatch(/<html[^>]* lang="en"/);
    expect(titleOf(html)).toBe("OAuth clients · Remy ID");
  });
});

describe("the error page for a request that needs sign-in (server/pages/_error.tsx)", () => {
  it("a page loader's 401 shows the sign-in screen, not the server's words", async () => {
    // A signature that doesn't verify: the page's router refuses it with 401 (server/app/page-rpc.ts).
    const response = await app.fetch(at("/sign-in"), {
      headers: { "x-remy-admin-ts": "1", "x-remy-admin-sig": "forged" },
      redirect: "manual",
    });
    expect(response.status, errorLogs()).toBe(401);
    const html = await response.text();
    expect(titleOf(html)).toBe("Please sign in to continue · Remy ID");
    expect(wordsOf(html)).toContain("You need to sign in to see this page.");
    expect(html).toMatch(/<a [^>]*href="\/sign-in"[^>]*>Sign in<\/a>/);
    expect(wordsOf(html)).not.toContain("Invalid admin signature");
  });
});

describe("a title on every tab (void.config.ts titleTemplate, each page's head())", () => {
  it("the public pages, translated", async () => {
    const signIn = await (await app.fetch(at("/sign-in"), { redirect: "manual" })).text();
    expect(titleOf(signIn)).toBe("Sign in · Remy ID");
    const home = await (await app.fetch(at("/"), { redirect: "manual" })).text();
    expect(titleOf(home)).toBe("One account for every Remy app · Remy ID");
    const thai = await (
      await app.fetch(at("/sign-in"), { headers: { "accept-language": "th" }, redirect: "manual" })
    ).text();
    expect(titleOf(thai)).toBe("เข้าสู่ระบบ · Remy ID");
    const cookie = await signedIn("titled@remy-id.test");
    const account = await (
      await app.fetch(at("/account"), { headers: { cookie }, redirect: "manual" })
    ).text();
    expect(titleOf(account)).toBe("Account · Remy ID");
    // The passkeys section and the new-address button render on the server (signed in just now).
    expect(wordsOf(account)).toContain("Passkeys");
    expect(wordsOf(account)).toContain("You have no passkeys yet.");
    expect(wordsOf(account)).toContain("Change email address");
    const consent = await (
      await app.fetch(at("/consent?client_id=nobody"), { headers: { cookie }, redirect: "manual" })
    ).text();
    expect(titleOf(consent)).toBe("Allow access · Remy ID");
  });

  it("every staff page, in English", async () => {
    const cookie = await signedIn(STAFF);
    const titles: Record<string, string> = {
      "/admin/setup": "Setup",
      "/admin/apps": "Remy apps",
      "/admin/clients": "OAuth clients",
      "/admin/users": "Users and sessions",
      "/admin/audit": "Audit log",
      "/admin/keys": "Signing keys",
    };
    for (const [path, title] of Object.entries(titles)) {
      const response = await app.fetch(at(path), { headers: { cookie }, redirect: "manual" });
      expect(response.status, `${path}\n${errorLogs()}`).toBe(200);
      expect(titleOf(await response.text()), path).toBe(`${title} · Remy ID`);
    }
  });
});

describe("the app's registered name (server/pages/sign-in.server.ts, consent.server.ts)", () => {
  it("/sign-in names the app of a request Better Auth signed, from its client_name", async () => {
    const redirectUri = await registerApp("screens-app", "Screens Test App");
    const authorize = new URLSearchParams({
      response_type: "code",
      client_id: "screens-app",
      redirect_uri: redirectUri,
      scope: "openid profile email",
      state: "state-1",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    });
    const sent = await app.fetch(at(`/api/auth/oauth2/authorize?${authorize.toString()}`), {
      redirect: "manual",
    });
    expect(sent.status, errorLogs()).toBe(302);
    const signInUrl = new URL(sent.headers.get("location") ?? "", ORIGIN);
    expect(signInUrl.pathname).toBe("/sign-in");
    expect(signInUrl.searchParams.get("sig")).toBeTruthy();
    const html = await (await app.fetch(signInUrl.href, { redirect: "manual" })).text();
    expect(wordsOf(html)).toContain("After you sign in, you'll continue to Screens Test App.");

    // Sent back by a provider with an error, the signed request still names the app.
    signInUrl.searchParams.set("error", "access_denied");
    const back = await (await app.fetch(signInUrl.href, { redirect: "manual" })).text();
    expect(wordsOf(back)).toContain("you'll continue to Screens Test App.");
  });

  it("/sign-in names nothing for a client_id typed into the URL", async () => {
    await registerApp("screens-typed", "Typed Test App");
    for (const query of [
      "client_id=screens-typed",
      "client_id=Evil%20Bank&sig=forged&ba_param=client_id",
    ]) {
      const html = await (await app.fetch(at(`/sign-in?${query}`), { redirect: "manual" })).text();
      const words = wordsOf(html);
      expect(words, query).not.toContain("Typed Test App");
      expect(words, query).not.toContain("you'll continue to");
    }
  });

  it("/consent names a registered app by its client_name, and no app for an unknown client_id", async () => {
    await registerApp("screens-consent", "Consent Test App");
    const cookie = await signedIn("consenting@remy-id.test");
    const known = await (
      await app.fetch(at("/consent?client_id=screens-consent&scope=openid%20email"), {
        headers: { cookie },
        redirect: "manual",
      })
    ).text();
    expect(wordsOf(known)).toContain("Allow Consent Test App to use your Remy ID account?");
    const unknown = await (
      await app.fetch(at("/consent?client_id=Evil%20Bank&scope=openid"), {
        headers: { cookie },
        redirect: "manual",
      })
    ).text();
    expect(wordsOf(unknown)).toContain("Allow this Remy app to use your Remy ID account?");
    expect(wordsOf(unknown)).not.toContain("Allow Evil Bank");
  });
});

describe("readable sign-in errors (server/lib/sign-in-errors.ts)", () => {
  it("a known code gets its own sentence", async () => {
    const cases: Record<string, string> = {
      access_denied: "Sign-in was cancelled. Try again, or choose another way to sign in.",
      state_mismatch: "This sign-in expired or was opened in another tab. Please start again.",
      email_not_found:
        "Google or Apple didn't share an email address with us, so we couldn't sign you in.",
      account_disabled: "This account has been disabled and can't be used to sign in.",
    };
    for (const [code, words] of Object.entries(cases)) {
      const html = await (
        await app.fetch(at(`/sign-in?error=${code}`), { redirect: "manual" })
      ).text();
      expect(alertOf(html), code).toContain(words);
      expect(alertOf(html), code).not.toContain("reference");
    }
  });

  it("an unknown code is never shown: the sentence gives a reference instead", async () => {
    const response = await app.fetch(at("/sign-in?error=invalid_code_verifier"), {
      headers: { "cf-ray": "8a1b2c3d4e5f6789-SJC" },
      redirect: "manual",
    });
    expect(response.status, errorLogs()).toBe(200);
    const alert = alertOf(await response.text());
    expect(alert).toBe(
      "We couldn't complete sign-in. Please try again, or choose another way to sign in. If this keeps happening, contact an administrator and mention reference 8a1b2c3d4e5f6789-SJC.",
    );
    // The code goes to the logs with the reference (on Cloudflare, the line's ray id), not to the page.
    expect(app.logs.map((log) => log.message).join("\n")).toContain("sign_in.error_shown");
  });

  it("text put into the URL as a code never reaches the page", async () => {
    const html = await (
      await app.fetch(at("/sign-in?error=Call%20us%20at%20555-0100"), { redirect: "manual" })
    ).text();
    const alert = alertOf(html);
    expect(alert).toContain("We couldn't complete sign-in.");
    expect(alert).not.toContain("555-0100");
    expect(alert).toMatch(/mention reference [0-9a-f]{16}\.$/);
  });
});
