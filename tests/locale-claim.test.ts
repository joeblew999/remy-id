// The person's language through sign-in, and out to apps as the OIDC `locale` claim
// (plans/languages.md; plans/remy-sport-on-remy-id.md gaps 1 and 6). Runs remy-id's REAL Better
// Auth config (src/auth.ts) over Void's local D1 (tests/auth-harness.ts) and drives it over HTTP
// like a browser and an app: the app's ui_locales reaches the sign-in page, the code email is in
// the sign-in page's language, a new account keeps that language, and the id_token and userinfo
// carry it as `locale` with the profile scope (and only then).
import { base64url } from "jose";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { SIGNIN_LOCALE_COOKIE } from "../src/lib/locale";
import { m } from "../src/paraglide/messages.js";
import { Browser, Mailbox, authWorld, insertClient, location, pkce, redeem } from "./auth-harness";
import type { AuthWorld, Client } from "./auth-harness";
import { exec, row, setupTestEnv } from "./_env";

const ALL_SCOPES = "openid profile email offline_access";

/** Loaded through a non-literal specifier, as tests/auth-harness.ts explains. */
const AUTH_CONFIG_MODULE = "../src/auth.ts";

const fx = setupTestEnv();
const mail = new Mailbox();
afterAll(() => mail.dispose());

async function world() {
  const w = await authWorld(fx, "");
  return { ...w, app: await insertClient(w.db, "remy-sport") };
}

type World = AuthWorld & { app: Client };

/** A browser in a language: the harness's browser, plus the page's sign-in language cookie. */
class LocaleBrowser extends Browser {
  constructor(
    readonly world: World,
    readonly acceptLanguage = "en-US,en;q=0.9",
  ) {
    super(world, mail);
  }

  override send(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("accept-language", this.acceptLanguage);
    return super.send(path, { ...init, headers });
  }

  /**
   * Email-code sign-in as the /sign-in page does it: the page in `pageLocale` hands its language
   * over (src/lib/i18n.ts handOverSignInLocale) before sending the code.
   */
  async signInFrom(email: string, pageLocale?: string, oauthQuery?: string) {
    this.mail.clear();
    if (pageLocale) {
      this.cookies.set(SIGNIN_LOCALE_COOKIE, pageLocale);
    }
    const sent = await this.postJson("/email-otp/send-verification-otp", {
      email,
      type: "sign-in",
    });
    expect(sent.status).toBe(200);
    const message = this.mail.sent.find((x) => x.to === email);
    const otp = /\d{6}/.exec(message?.text ?? "")?.[0] ?? "";
    expect(otp).toMatch(/^\d{6}$/);
    const res = await this.postJson("/sign-in/email-otp", {
      email,
      otp,
      ...(oauthQuery ? { oauth_query: oauthQuery } : null),
    });
    expect(res.status).toBe(200);
    return { otp, message, res };
  }
}

function authorizePath(
  client: Client,
  challenge: string,
  scope: string,
  extra: Record<string, string> = {},
) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope,
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...extra,
  });
  return `/oauth2/authorize?${query.toString()}`;
}

const TokensSchema = z.object({ access_token: z.string(), id_token: z.string() });
const ClaimsSchema = z.looseObject({ sub: z.string(), locale: z.string().optional() });

function jwtClaims(token: string): z.infer<typeof ClaimsSchema> {
  const [, payload = ""] = token.split(".");
  // jose's base64url, not Buffer: the tests program sees @cloudflare/workers-types (Buffer: any).
  return ClaimsSchema.parse(JSON.parse(new TextDecoder().decode(base64url.decode(payload))));
}

/** A signed-in browser's app sign-in: authorize (skip-consent client), redeem, read userinfo. */
async function appSignIn(browser: LocaleBrowser, scope: string) {
  const w = browser.world;
  const { app } = w;
  const p = pkce();
  const res = await browser.send(authorizePath(app, p.challenge, scope));
  expect(res.status).toBe(302);
  const code = location(res).searchParams.get("code") ?? "";
  expect(code).toBeTruthy();
  const tokenRes = await redeem(w, app, code, p);
  expect(tokenRes.status).toBe(200);
  const tokens = TokensSchema.parse(await tokenRes.json());
  const userinfoRes = await w.handle(
    new Request(`${w.base}/api/auth/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }),
  );
  expect(userinfoRes.status).toBe(200);
  return {
    idToken: jwtClaims(tokens.id_token),
    userinfo: ClaimsSchema.parse(await userinfoRes.json()),
  };
}

const LocaleRowSchema = z.object({ locale: z.string().nullable() }).nullable();

async function savedLocaleOf(w: World, email: string): Promise<string | null> {
  const saved = await row(w.db, 'SELECT locale FROM "user" WHERE email = ?', email);
  return LocaleRowSchema.parse(saved)?.locale ?? null;
}

describe("ui_locales reaches the sign-in page", () => {
  it("is in the /sign-in query Better Auth sends the browser to, with the rest of the request", async () => {
    const w = await world();
    const browser = new LocaleBrowser(w);
    const res = await browser.send(
      authorizePath(w.app, pkce().challenge, ALL_SCOPES, { ui_locales: "th en" }),
    );
    expect(res.status).toBe(302);
    const to = location(res);
    expect(to.pathname).toBe("/sign-in");
    expect(to.searchParams.get("ui_locales")).toBe("th en");
    expect(to.searchParams.get("sig")).toBeTruthy();
  });
});

describe("the sign-in code email", () => {
  it("says the code works for 10 minutes in every language, as src/auth.ts makes it", async () => {
    const mod: unknown = await import(/* @vite-ignore */ AUTH_CONFIG_MODULE);
    const minutes =
      typeof mod === "object" && mod !== null && "CODE_MINUTES" in mod ? mod.CODE_MINUTES : null;
    expect(minutes).toBe(10);
  });

  it("is written in the sign-in page's language", async () => {
    const w = await world();
    const { otp, message } = await new LocaleBrowser(w).signInFrom("somchai@remy-id.test", "th");
    expect(message?.subject).toBe(m.email_otp_subject({ otp }, { locale: "th" }));
    expect(message?.text).toBe(
      m.email_otp_body(
        { otp, purpose: m.email_otp_purpose_sign_in({}, { locale: "th" }) },
        { locale: "th" },
      ),
    );
    expect(message?.subject).not.toBe(m.email_otp_subject({ otp }, { locale: "en" }));
  });

  it("falls back to the browser's language, then English", async () => {
    const w = await world();
    const arabic = await new LocaleBrowser(w, "ar-SA,ar;q=0.9").signInFrom("layla@remy-id.test");
    expect(arabic.message?.subject).toBe(
      m.email_otp_subject({ otp: arabic.otp }, { locale: "ar" }),
    );
    const other = await new LocaleBrowser(w, "tlh").signInFrom("worf@remy-id.test");
    expect(other.message?.subject).toBe(m.email_otp_subject({ otp: other.otp }, { locale: "en" }));
  });
});

describe("the account's saved language", () => {
  it("is the sign-in page's language when a new account signs in", async () => {
    const w = await world();
    await new LocaleBrowser(w, "en").signInFrom("somchai@remy-id.test", "th");
    expect(await savedLocaleOf(w, "somchai@remy-id.test")).toBe("th");
  });

  it("is set on the next sign-in for an account that has none, and then kept", async () => {
    const w = await world();
    await new LocaleBrowser(w).signInFrom("old@remy-id.test", "de");
    await exec(w.db, 'UPDATE "user" SET locale = NULL WHERE email = ?', "old@remy-id.test");

    await new LocaleBrowser(w).signInFrom("old@remy-id.test", "fr");
    expect(await savedLocaleOf(w, "old@remy-id.test")).toBe("fr");

    // Signing in from a page in another language does not overwrite a saved choice.
    await new LocaleBrowser(w).signInFrom("old@remy-id.test", "ja");
    expect(await savedLocaleOf(w, "old@remy-id.test")).toBe("fr");
  });

  it("cannot be set through Better Auth's own update-user endpoint", async () => {
    const w = await world();
    const browser = new LocaleBrowser(w);
    await browser.signInFrom("somchai@remy-id.test", "th");
    await browser.postJson("/update-user", { locale: "ru" });
    expect(await savedLocaleOf(w, "somchai@remy-id.test")).toBe("th");
  });
});

describe("the OIDC locale claim", () => {
  it("is in the id_token and userinfo with the profile scope", async () => {
    const w = await world();
    const browser = new LocaleBrowser(w);
    await browser.signInFrom("mei@remy-id.test", "zh-TW");

    const { idToken, userinfo } = await appSignIn(browser, "openid profile email");

    expect(idToken.locale).toBe("zh-TW");
    expect(userinfo.locale).toBe("zh-TW");
    expect(userinfo.sub).toBe(idToken.sub);
  });

  it("is left out without the profile scope", async () => {
    const w = await world();
    const browser = new LocaleBrowser(w);
    await browser.signInFrom("mei@remy-id.test", "zh-TW");

    const { idToken, userinfo } = await appSignIn(browser, "openid email");

    expect(idToken.locale).toBeUndefined();
    expect(userinfo.locale).toBeUndefined();
  });

  it("is left out when the account has no saved language", async () => {
    const w = await world();
    const browser = new LocaleBrowser(w);
    await browser.signInFrom("nobody@remy-id.test", "th");
    await exec(w.db, 'UPDATE "user" SET locale = NULL');

    const { idToken, userinfo } = await appSignIn(browser, "openid profile email");

    expect(idToken.locale).toBeUndefined();
    expect(userinfo.locale).toBeUndefined();
  });

  it("is advertised in the discovery document", async () => {
    const w = await world();
    const res = await w.handle(new Request(`${w.base}/api/auth/.well-known/openid-configuration`));
    expect(res.status).toBe(200);
    const doc = z.object({ claims_supported: z.array(z.string()) }).parse(await res.json());
    expect(doc.claims_supported).toContain("locale");
  });
});
