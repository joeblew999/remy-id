// login_hint and idp_hint (plans/remy-sport-on-remy-id.md N3): an app's authorize request names
// the address to fill in and the sign-in method to go straight to. The hints travel in the query
// @better-auth/oauth-provider signs and hands to /sign-in (checked against the real src/auth.ts),
// and the page decides from them what to show first (src/lib/sign-in-hints.ts).
import { describe, expect, it, vi } from "vite-plus/test";
import {
  autoStartProvider,
  focusedMethod,
  readIdpHint,
  readLoginHint,
} from "../src/lib/sign-in-hints";
import { Browser, SCOPE, authWorld, insertClient, location, pkce } from "./auth-harness";
import type { Mailbox } from "./auth-harness";

const mail = vi.hoisted((): Mailbox => ({ sent: [] }));
vi.mock("void", () => ({ waitUntil: (promise: Promise<unknown>) => promise }));
vi.mock("void/email", () => ({
  sendEmail: async (message: { to: string; text: string }) => {
    mail.sent.push(message);
    return { ok: true };
  },
}));

const ALL = { google: true, apple: true, email: true };

describe("reading the hints", () => {
  it("fills in only something shaped like an email address", () => {
    expect(readLoginHint("?login_hint=%20pat%40example.com%20")).toBe("pat@example.com");
    expect(readLoginHint("?login_hint=opaque-user-id")).toBeNull();
    expect(readLoginHint("?login_hint=two%20words%40example.com")).toBeNull();
    expect(readLoginHint(`?login_hint=${"a".repeat(250)}%40example.com`)).toBeNull();
    expect(readLoginHint("?client_id=x")).toBeNull();
  });

  it("knows google, apple and email, and nothing else", () => {
    expect(readIdpHint("?idp_hint=google")).toBe("google");
    expect(readIdpHint("?idp_hint=Apple")).toBe("apple");
    expect(readIdpHint("?idp_hint=email")).toBe("email");
    expect(readIdpHint("?idp_hint=facebook")).toBeNull();
    expect(readIdpHint("")).toBeNull();
  });
});

describe("what the page shows first", () => {
  it("shows the hinted method alone, with the others one tap away", () => {
    expect(focusedMethod("email", ALL)).toBe("email");
    expect(focusedMethod("google", ALL)).toBe("google");
    expect(focusedMethod(null, ALL)).toBeNull();
  });

  it("ignores a hint for a method that is off, and has nothing to hide when it is the only one", () => {
    expect(focusedMethod("apple", { ...ALL, apple: false })).toBeNull();
    expect(focusedMethod("email", { google: false, apple: false, email: true })).toBeNull();
  });

  it("starts Google or Apple at once, unless the person just came back from it with an error", () => {
    expect(autoStartProvider("google", ALL, "?idp_hint=google&sig=x")).toBe("google");
    expect(autoStartProvider("apple", ALL, "?idp_hint=apple")).toBe("apple");
    expect(autoStartProvider("apple", ALL, "?idp_hint=apple&error=access_denied")).toBeNull();
    expect(autoStartProvider("google", { ...ALL, google: false }, "")).toBeNull();
    expect(autoStartProvider("email", ALL, "")).toBeNull();
    expect(autoStartProvider(null, ALL, "")).toBeNull();
  });
});

describe("the hints reach /sign-in in the signed query (real src/auth.ts)", () => {
  it("passes login_hint and idp_hint through untouched, under the signature", async () => {
    const w = await authWorld("admin@remy-id.test");
    const client = await insertClient(w.sqlite, "remy-sport-staging");
    const p = pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: client.redirectUri,
      scope: SCOPE,
      state: "s",
      code_challenge: p.challenge,
      code_challenge_method: "S256",
      login_hint: "pat@example.com",
      idp_hint: "email",
    });
    const res = await new Browser(w, mail).send(`/oauth2/authorize?${query.toString()}`);
    expect(res.status).toBe(302);
    const signIn = location(res);
    expect(signIn.pathname).toBe("/sign-in");
    expect(signIn.searchParams.get("sig")).toBeTruthy();
    expect(readLoginHint(signIn.search)).toBe("pat@example.com");
    expect(readIdpHint(signIn.search)).toBe("email");
  });
});
