import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { RemyIdError } from "../../js/src/index.js";
import type { Provider } from "../../js/src/index.js";
import { createClient } from "./core.js";
import type { Credential, HttpAnswer, Phone, Settings } from "./core.js";

const ISSUER = "https://id.test/api/auth";
const REDIRECT = "com.example.notes:/oauth/callback";
const settings: Settings = {
  issuer: ISSUER,
  clientId: "notes-app",
  redirectUri: REDIRECT,
  resource: "api://notes",
};
const EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";

const jwt = (claims: object) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

/** A phone and a Remy ID that behaves, with parts to break. */
function world(change: { native?: Credential; grants?: Array<string>; claims?: object } = {}) {
  const w = {
    stored: null as string | null,
    forms: [] as Array<Record<string, string>>,
    pages: [] as Array<URL>,
    hashes: [] as Array<string>,
    order: [] as Array<string>,
    refreshes: 0,
    refuseRefresh: false,
    offline: false,
    redirect: (page: URL) =>
      `${REDIRECT}?code=c1&state=${page.searchParams.get("state")}&iss=${encodeURIComponent(ISSUER)}`,
    userSub: "person-1",
  };
  const claims = (more: object = {}) => ({
    iss: ISSUER,
    aud: "notes-app",
    sub: "person-1",
    exp: Date.now() / 1000 + 600,
    ...more,
    ...change.claims,
  });
  const phone: Phone = {
    async get(url): Promise<HttpAnswer> {
      if (w.offline) {
        throw new Error("offline");
      }
      if (url === `${ISSUER}/.well-known/openid-configuration`) {
        return {
          status: 200,
          data: {
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/oauth2/authorize`,
            token_endpoint: `${ISSUER}/oauth2/token`,
            userinfo_endpoint: `${ISSUER}/oauth2/userinfo`,
            revocation_endpoint: `${ISSUER}/oauth2/revoke`,
            grant_types_supported: change.grants ?? ["authorization_code", EXCHANGE],
            authorization_response_iss_parameter_supported: true,
          },
        };
      }
      return { status: 200, data: { sub: w.userSub, email: "a@b.test", email_verified: true } };
    },
    async postForm(url, form): Promise<HttpAnswer> {
      if (w.offline) {
        throw new Error("offline");
      }
      w.forms.push(form);
      if (url.endsWith("/revoke")) {
        return { status: 200, data: "" };
      }
      if (form.grant_type === "refresh_token") {
        w.refreshes += 1;
        w.order.push("refresh");
        if (w.refuseRefresh) {
          return { status: 400, data: { error: "invalid_grant" } };
        }
      }
      return {
        status: 200,
        data: {
          token_type: "Bearer",
          access_token: `access-${w.forms.length}`,
          expires_in: 900,
          refresh_token: `refresh-${w.forms.length}`,
          id_token: jwt(claims({ nonce: w.pages.at(-1)?.searchParams.get("nonce") })),
          ...(form.grant_type === EXCHANGE ? { remy_identity_created: true } : null),
        },
      };
    },
    load: async () => w.stored,
    save: async (value) => {
      w.order.push("save");
      w.stored = value;
    },
    clear: async () => {
      w.stored = null;
    },
    openPage: async (url) => {
      const page = new URL(url);
      w.pages.push(page);
      return w.redirect(page);
    },
    closePage: async () => false,
    hasNative: (provider: Provider) => change.native?.provider === provider,
    native: async (_provider, hash) => {
      w.hashes.push(hash);
      return change.native ?? null;
    },
  };
  return { w, phone, client: createClient(settings, phone) };
}

const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => "no error",
    (error: unknown) => (error instanceof RemyIdError ? error.code : String(error)),
  );

describe("Remy ID's page", () => {
  it("signs in with PKCE and keeps only the refresh token", async () => {
    const { w, client } = world();
    const user = await client.signIn({ provider: "google", prompt: "login" });
    expect(user).toMatchObject({ sub: "person-1", email: "a@b.test", emailVerified: true });
    const page = w.pages[0].searchParams;
    expect(page.get("idp_hint")).toBe("google");
    expect(page.get("prompt")).toBe("login");
    expect(page.get("code_challenge_method")).toBe("S256");
    const form = w.forms[0];
    expect(form.resource).toBe("api://notes");
    expect(createHash("sha256").update(form.code_verifier).digest("base64url")).toBe(
      page.get("code_challenge")!,
    );
    expect(JSON.parse(w.stored!)).toEqual({
      v: 1,
      issuer: ISSUER,
      client_id: "notes-app",
      sub: "person-1",
      refresh_token: "refresh-1",
    });
  });

  it("stops before any exchange on a wrong state, issuer, repeated code or error", async () => {
    const cases: Array<[string, (page: URL) => string]> = [
      ["state_mismatch", () => `${REDIRECT}?code=c&state=other&iss=${ISSUER}`],
      [
        "issuer_mismatch",
        (p) => `${REDIRECT}?code=c&state=${p.searchParams.get("state")}&iss=https://evil.test`,
      ],
      ["issuer_mismatch", (p) => `${REDIRECT}?code=c&state=${p.searchParams.get("state")}`],
      [
        "authorization",
        (p) => `${REDIRECT}?code=c&code=d&state=${p.searchParams.get("state")}&iss=${ISSUER}`,
      ],
      [
        "cancelled",
        (p) => `${REDIRECT}?error=access_denied&state=${p.searchParams.get("state")}&iss=${ISSUER}`,
      ],
    ];
    for (const [code, redirect] of cases) {
      const { w, client } = world();
      w.redirect = redirect;
      expect(await codeOf(client.signIn())).toBe(code);
      expect(w.forms).toEqual([]);
      expect(w.stored).toBeNull();
    }
  });

  it("refuses an id_token for another app, issuer, sign-in or time, and stores nothing", async () => {
    for (const claims of [
      { aud: "other" },
      { iss: "https://evil.test" },
      { nonce: "other" },
      { exp: 1 },
    ]) {
      const { w, client } = world({ claims });
      expect(await codeOf(client.signIn())).toBe("id_token");
      expect(w.stored).toBeNull();
    }
  });

  it("refuses userinfo about someone else", async () => {
    const { w, client } = world();
    w.userSub = "person-2";
    expect(await codeOf(client.signIn())).toBe("userinfo");
    expect(w.stored).toBeNull();
  });
});

describe("the native buttons", () => {
  it("trades Google's ID token, giving Google only the nonce's hash", async () => {
    const { w, client } = world({ native: { provider: "google", idToken: "google-token" } });
    expect(await client.signIn({ provider: "google" })).toMatchObject({ isNew: true });
    expect(w.pages).toEqual([]);
    const form = w.forms[0];
    expect(form).toMatchObject({
      grant_type: EXCHANGE,
      client_id: "notes-app",
      subject_token: "google-token",
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
    });
    expect(form.nonce).toMatch(/^[A-Za-z0-9._~-]{22,256}$/);
    expect(w.hashes[0]).toBe(createHash("sha256").update(form.nonce).digest("hex"));
    expect((await client.currentUser())?.isNew).toBeUndefined();
  });

  it("trades Apple's one-time code, with the name", async () => {
    const { w, client } = world({ native: { provider: "apple", code: "a1", name: "Ada L" } });
    await client.signIn({ provider: "apple" });
    expect(w.forms[0]).toMatchObject({
      subject_token: "a1",
      subject_token_type: "https://remy-id.ubuntusoftware.net/token-type/apple-authorization-code",
      name: "Ada L",
    });
  });

  it("uses Remy ID's page when there is no button or Remy ID has no exchange", async () => {
    const other = world({ native: { provider: "apple", code: "a1" } });
    await other.client.signIn({ provider: "google" });
    expect(other.w.pages).toHaveLength(1);
    const old = world({
      native: { provider: "google", idToken: "t" },
      grants: ["authorization_code"],
    });
    await old.client.signIn({ provider: "google" });
    expect(old.w.pages).toHaveLength(1);
    expect(old.w.hashes).toEqual([]);
  });
});

describe("the session", () => {
  it("comes back after a restart, saving the new refresh token first", async () => {
    const { w, phone, client } = world();
    await client.signIn();
    w.order = [];
    const again = createClient(settings, phone);
    expect((await again.currentUser())?.sub).toBe("person-1");
    expect(w.order).toEqual(["refresh", "save"]);
    expect(JSON.parse(w.stored!).refresh_token).toBe("refresh-2");
  });

  it("refreshes once for calls made together", async () => {
    const { w, phone, client } = world();
    await client.signIn();
    const again = createClient(settings, phone);
    const tokens = await Promise.all([
      again.accessToken(),
      again.accessToken(),
      again.currentUser(),
    ]);
    expect(w.refreshes).toBe(1);
    expect(tokens[0]).toBe(tokens[1]);
  });

  it("is over when Remy ID refuses the refresh, and kept when the network fails", async () => {
    const { w, phone, client } = world();
    await client.signIn();
    const kept = w.stored;
    w.offline = true;
    expect(await codeOf(createClient(settings, phone).currentUser())).toBe("network");
    expect(w.stored).toBe(kept);
    w.offline = false;
    w.refuseRefresh = true;
    const again = createClient(settings, phone);
    expect(await codeOf(again.accessToken())).toBe("signed_out");
    expect(w.stored).toBeNull();
    expect(await again.currentUser()).toBeNull();
  });

  it("never sends a session stored for another Remy ID", async () => {
    const { w, client } = world();
    w.stored = JSON.stringify({
      v: 1,
      issuer: "https://other.test",
      client_id: "notes-app",
      sub: "x",
      refresh_token: "r",
    });
    expect(await client.currentUser()).toBeNull();
    expect(w.stored).toBeNull();
    expect(w.forms).toEqual([]);
  });

  it("ends on sign-out, even offline", async () => {
    const { w, client } = world();
    await client.signIn();
    expect(await client.signOut()).toEqual({ revoked: true });
    expect(w.forms.at(-1)).toMatchObject({ token: "refresh-1", token_type_hint: "refresh_token" });
    await client.signIn();
    w.offline = true;
    expect(await client.signOut()).toEqual({ revoked: false });
    expect(w.stored).toBeNull();
  });
});

it("refuses a Remy ID that isn't https", () => {
  expect(() => createClient({ ...settings, issuer: "http://id.test" }, world().phone)).toThrow();
});
