// Sign in with Apple, server side (src/lib/apple.ts), against the fake Apple (tests/_fake-apple.ts):
// client secret minting and rotation, the setup probe, token revocation for account deletion, and
// server-to-server notifications. Nothing here reaches the network.
import { symmetricEncrypt } from "better-auth/crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  APPLE_CLIENT_SECRET_MAX_SECONDS,
  APPLE_CLIENT_SECRET_RENEW_SECONDS,
  APPLE_CLIENT_SECRET_TTL_SECONDS,
  APPLE_CLOCK_SKEW_SECONDS,
  APPLE_ISSUER,
  APPLE_NOTICE_MAX_AGE_SECONDS,
  APPLE_PROBE_CODE,
  APPLE_TOKEN_URL,
  AppleConfigError,
  appleClientSecret,
  appleJwks,
  appleKeyThumbprint,
  appleSecretNeedsRenewal,
  appleSettingsProblems,
  checkApplePrivateKey,
  classifyAppleAuthorize,
  createAppleClientSecret,
  d1AppleReplayStore,
  idTokenAudience,
  isApplePrivateRelayEmail,
  missingAppleSettings,
  pemToDer,
  planAppleNotice,
  probeAppleBundleId,
  probeAppleClientGone,
  probeAppleClientSecret,
  probeAppleSetup,
  readAppleSettings,
  resetAppleCachesForTests,
  revokeAppleForUser,
  revokeAppleToken,
  verifyAppleNotification,
} from "../src/lib/apple";
import type { AppleFetch, AppleKey, AppleNotificationType, AppleSettings } from "../src/lib/apple";
import { revokeProviders } from "../src/lib/provider-revokers";
import { exec, row, setupTestEnv } from "./_env";
import { createFakeApple } from "./_fake-apple";
import type { FakeApple } from "./_fake-apple";

const SERVICES_ID = "net.example.remy-id";
const BUNDLE_ID = "net.example.sport";
const RETURN_URL = "https://remy-id.example/api/auth/callback/apple";
const AUTH_SECRET = "apple-test-better-auth-secret-0123456789abcdef";

const fx = setupTestEnv();

const SegmentSchema = z.record(z.string(), z.json());

// Buffer is `any` in the tests' type program (@cloudflare/workers-types comes in with void/db and
// void/email/testing and declares it so), so base64 goes through btoa/atob here.
const base64 = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCodePoint(...new Uint8Array(bytes)));
const base64Url = (bytes: ArrayBuffer | Uint8Array) =>
  base64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const fromBase64Url = (text: string) =>
  new TextDecoder().decode(
    Uint8Array.from(
      atob(text.replaceAll("-", "+").replaceAll("_", "/")),
      (c) => c.codePointAt(0) ?? 0,
    ),
  );

function segment(jwt: string, index: 0 | 1): z.infer<typeof SegmentSchema> {
  return SegmentSchema.parse(JSON.parse(fromBase64Url(jwt.split(".")[index])));
}

const enc = (v: object) => base64Url(new TextEncoder().encode(JSON.stringify(v)));

/** Settings for probeAppleSetup from the fake's, with some replaced. */
function probeInput(fake: FakeApple, overrides: Partial<AppleSettings> = {}) {
  return { settings: { ...fake.settings(), ...overrides }, redirectUri: RETURN_URL, now: fake.now };
}

const offline: AppleFetch = async () => {
  throw new Error("offline");
};

/** Signs an ES256 JWT with a .p8 by hand, for secrets src/lib/apple.ts would never mint. */
async function signEs256(pem: string, header: object, claims: object): Promise<string> {
  const der = pemToDer(pem);
  if (!der) {
    throw new Error("bad pem");
  }
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const input = `${enc(header)}.${enc(claims)}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(input),
  );
  return `${input}.${base64Url(sig)}`;
}

const ErrorBodySchema = z.object({ error: z.string() });

async function tokenError(fake: FakeApple, form: Record<string, string>): Promise<string | null> {
  const res = await fake.fetch(APPLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  const parsed = ErrorBodySchema.safeParse(await res.json());
  return parsed.success ? parsed.data.error : null;
}

async function probe(fake: FakeApple, clientSecret: string, clientId = SERVICES_ID) {
  return probeAppleClientSecret({ clientId, clientSecret, redirectUri: RETURN_URL }, fake.fetch);
}

beforeEach(() => {
  resetAppleCachesForTests();
});

describe("client secret", () => {
  it("is an ES256 JWT (kid = Key ID, iss = Team ID, sub = client_id, aud = Apple) that Apple accepts", async () => {
    const fake = await createFakeApple();
    const minted = await createAppleClientSecret(fake.settings(), SERVICES_ID, { now: fake.now });

    expect(segment(minted.token, 0)).toEqual({ alg: "ES256", kid: fake.key.keyId });
    const claims = segment(minted.token, 1);
    expect(claims).toEqual({
      iss: fake.teamId,
      iat: minted.issuedAt,
      exp: minted.expiresAt,
      aud: APPLE_ISSUER,
      sub: SERVICES_ID,
    });
    expect(minted.expiresAt - minted.issuedAt).toBe(
      APPLE_CLIENT_SECRET_TTL_SECONDS + APPLE_CLOCK_SKEW_SECONDS,
    );
    expect(minted.expiresAt - minted.issuedAt).toBeLessThanOrEqual(APPLE_CLIENT_SECRET_MAX_SECONDS);
    expect(await probe(fake, minted.token)).toBe("valid");
  });

  it("refuses a lifetime past Apple's 6 months instead of shortening it", async () => {
    const fake = await createFakeApple();
    const settings = fake.settings();
    const longest = APPLE_CLIENT_SECRET_MAX_SECONDS - APPLE_CLOCK_SKEW_SECONDS;

    const sixMonths = await createAppleClientSecret(settings, SERVICES_ID, {
      now: fake.now,
      ttlSeconds: longest,
    });
    expect(sixMonths.expiresAt - sixMonths.issuedAt).toBe(APPLE_CLIENT_SECRET_MAX_SECONDS);
    expect(await probe(fake, sixMonths.token)).toBe("valid");

    for (const ttlSeconds of [longest + 1, 0, -5, 1.5]) {
      await expect(
        createAppleClientSecret(settings, SERVICES_ID, { now: fake.now, ttlSeconds }),
      ).rejects.toThrow(RangeError);
    }
  });

  it("refuses bad settings without repeating the key", async () => {
    const fake = await createFakeApple();
    const body = fake.key.privateKeyPem.split("\n")[1];
    const bad = { ...fake.settings(), teamId: "short" };
    const error: unknown = await createAppleClientSecret(bad, SERVICES_ID).catch(
      (error_: unknown) => error_,
    );
    expect(error).toBeInstanceOf(AppleConfigError);
    expect(String(error)).toContain("Team ID");
    expect(String(error)).not.toContain(body);

    expect(appleSettingsProblems({ ...fake.settings(), privateKeyPem: "not a key" })).toEqual([
      "The key must be the AuthKey_<KEY_ID>.p8 file Apple let you download once.",
    ]);
    expect(appleSettingsProblems({ ...fake.settings(), servicesId: "remy id" })).toHaveLength(1);
    expect(
      await checkApplePrivateKey("-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----"),
    ).toMatch(/^Not a \.p8 key file/);
    const rsa = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
      },
      true,
      ["sign"],
    );
    const rsaPem = `-----BEGIN PRIVATE KEY-----\n${base64(await crypto.subtle.exportKey("pkcs8", rsa.privateKey))}\n-----END PRIVATE KEY-----`;
    expect(await checkApplePrivateKey(rsaPem)).toMatch(/not an EC P-256 private key/);
    expect(await checkApplePrivateKey(fake.key.privateKeyPem)).toBeNull();
  });

  it("reads the .p8 as a file, squeezed onto one line, or bare base64; thumbprints its public half", async () => {
    const fake = await createFakeApple();
    const pem = fake.key.privateKeyPem;
    const oneLine = pem.trim().replaceAll("\n", String.raw`\n`);
    const bare = pem.split("\n").slice(1, -2).join("");
    const thumb = await appleKeyThumbprint(pem);
    expect(thumb).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await appleKeyThumbprint(oneLine)).toBe(thumb);
    expect(await appleKeyThumbprint(bare)).toBe(thumb);
    expect(await appleKeyThumbprint((await fake.addKey()).privateKeyPem)).not.toBe(thumb);
    expect(await appleKeyThumbprint("nope")).toBeNull();
    const minted = await createAppleClientSecret(
      { ...fake.settings(), privateKeyPem: oneLine },
      SERVICES_ID,
      {
        now: fake.now,
      },
    );
    expect(await probe(fake, minted.token)).toBe("valid");
  });

  it("rotation: reused while more than half its life is left, then minted again; one per client_id and key", async () => {
    const fake = await createFakeApple();
    fake.registerClient({ clientId: BUNDLE_ID, kind: "app" });
    const settings = fake.settings();
    const t0 = fake.now;

    const first = await appleClientSecret(settings, SERVICES_ID, t0);
    const exp = Number(segment(first, 1).exp);
    const renewAt = (exp - APPLE_CLIENT_SECRET_RENEW_SECONDS) * 1000;
    expect(await appleClientSecret(settings, SERVICES_ID, t0 + 3_600_000)).toBe(first);
    expect(await appleClientSecret(settings, SERVICES_ID, renewAt - 1000)).toBe(first);
    expect(appleSecretNeedsRenewal({ expiresAt: exp }, renewAt - 1000)).toBe(false);
    expect(appleSecretNeedsRenewal({ expiresAt: exp }, renewAt + 1000)).toBe(true);

    const second = await appleClientSecret(settings, SERVICES_ID, renewAt + 1000);
    expect(second).not.toBe(first);
    expect(Number(segment(second, 1).exp)).toBeGreaterThan(exp);
    fake.now = renewAt + 1000;
    expect(await probe(fake, second)).toBe("valid");

    const forApp = await appleClientSecret(settings, BUNDLE_ID, renewAt + 1000);
    expect(segment(forApp, 1).sub).toBe(BUNDLE_ID);
    expect(await probe(fake, forApp, BUNDLE_ID)).toBe("valid");

    // A new key (rotated in Apple Developer, imported again) replaces the cached secret at once.
    const next = await fake.addKey();
    const rotated = await appleClientSecret(
      { ...settings, keyId: next.keyId, privateKeyPem: next.privateKeyPem },
      SERVICES_ID,
      renewAt + 2000,
    );
    expect(segment(rotated, 0).kid).toBe(next.keyId);
    expect(await probe(fake, rotated)).toBe("valid");
  });

  it("clock skew: a Worker clock up to a minute ahead still passes; ten minutes ahead doesn't", async () => {
    const fake = await createFakeApple();
    const settings = fake.settings();
    const ahead = await createAppleClientSecret(settings, SERVICES_ID, { now: fake.now + 45_000 });
    expect(await probe(fake, ahead.token)).toBe("valid");

    const farAhead = await createAppleClientSecret(settings, SERVICES_ID, {
      now: fake.now + 600_000,
    });
    expect(await probe(fake, farAhead.token)).toBe("invalid_client");
  });

  it("Apple refuses an expired secret, a wrong kid, a revoked key, another team, a wrong audience or another client's secret", async () => {
    const fake = await createFakeApple();
    fake.registerClient({ clientId: BUNDLE_ID, kind: "app" });
    const settings = fake.settings();
    const now = Math.floor(fake.now / 1000);

    const expired = await createAppleClientSecret(settings, SERVICES_ID, {
      now: fake.now - 2 * 86_400_000,
    });
    expect(await probe(fake, expired.token)).toBe("invalid_client");

    const wrongKid = await createAppleClientSecret(
      { ...settings, keyId: "ZZZZZZZZZZ" },
      SERVICES_ID,
      {
        now: fake.now,
      },
    );
    expect(await probe(fake, wrongKid.token)).toBe("invalid_client");

    const otherTeam = await createAppleClientSecret(
      { ...settings, teamId: "ZZZZZZZZZZ" },
      SERVICES_ID,
      {
        now: fake.now,
      },
    );
    expect(await probe(fake, otherTeam.token)).toBe("invalid_client");

    const wrongAud = await signEs256(
      settings.privateKeyPem,
      { alg: "ES256", kid: settings.keyId },
      {
        iss: settings.teamId,
        iat: now,
        exp: now + 600,
        aud: "https://example.com",
        sub: SERVICES_ID,
      },
    );
    expect(await probe(fake, wrongAud)).toBe("invalid_client");

    const forApp = await createAppleClientSecret(settings, BUNDLE_ID, { now: fake.now });
    expect(await probe(fake, forApp.token, SERVICES_ID)).toBe("invalid_client");

    const tooLong = await signEs256(
      settings.privateKeyPem,
      { alg: "ES256", kid: settings.keyId },
      {
        iss: settings.teamId,
        iat: now,
        exp: now + APPLE_CLIENT_SECRET_MAX_SECONDS + 1,
        aud: APPLE_ISSUER,
        sub: SERVICES_ID,
      },
    );
    expect(await probe(fake, tooLong)).toBe("invalid_client");

    const good = await createAppleClientSecret(settings, SERVICES_ID, { now: fake.now });
    fake.revokeKey(settings.keyId);
    expect(await probe(fake, good.token)).toBe("invalid_client");
  });

  it("why the probe sends an Apple-shaped code: a made-up one gets invalid_grant whatever the secret", async () => {
    const fake = await createFakeApple();
    const base = {
      client_id: SERVICES_ID,
      grant_type: "authorization_code",
      redirect_uri: RETURN_URL,
    };
    expect(
      await tokenError(fake, { ...base, client_secret: "not-a-jwt", code: "remy-id-setup-probe" }),
    ).toBe("invalid_grant");
    expect(
      await tokenError(fake, { ...base, client_secret: "not-a-jwt", code: APPLE_PROBE_CODE }),
    ).toBe("invalid_client");
    expect(await probe(fake, "not-a-jwt")).toBe("invalid_client");
  });
});

describe("setup probe", () => {
  it("passes when Apple accepts the Services ID, the return URL and the key", async () => {
    const fake = await createFakeApple();
    expect(await probeAppleSetup(probeInput(fake), { fetch: fake.fetch })).toEqual({
      authorize: "accepted",
      authorizeMessage: null,
      secret: "valid",
      warning: null,
    });
    const token = fake.calls.find((c) => c.path === "/auth/token");
    expect(token?.form.code).toBe(APPLE_PROBE_CODE);
    expect(token?.form.client_id).toBe(SERVICES_ID);
  });

  it("names a return URL Apple doesn't have", async () => {
    const fake = await createFakeApple({ returnUrls: ["https://elsewhere.example/cb"] });
    const result = await probeAppleSetup(probeInput(fake), { fetch: fake.fetch });
    expect(result.authorize).toBe("redirect_uri_mismatch");
    expect(result.secret).toBe("valid");
    expect(result.warning).toContain("return URL");
    expect(result.warning).toContain("Invalid web redirect url.");
  });

  it("names a Services ID Apple doesn't know (removed, unticked, or another team's)", async () => {
    const fake = await createFakeApple();
    const result = await probeAppleSetup(probeInput(fake, { servicesId: "net.example.nope" }), {
      fetch: fake.fetch,
    });
    expect(result.authorize).toBe("invalid_client");
    expect(result.secret).toBe("invalid_client");
    expect(result.warning).toContain("Services ID");
  });

  it("names a key Apple refuses, and doesn't send settings with format problems", async () => {
    const fake = await createFakeApple();
    fake.revokeKey(fake.key.keyId);
    const revoked = await probeAppleSetup(probeInput(fake), { fetch: fake.fetch });
    expect(revoked).toMatchObject({ authorize: "accepted", secret: "invalid_client" });
    expect(revoked.warning).toContain("client secret");

    const calls = fake.calls.length;
    const badFormat = await probeAppleSetup(probeInput(fake, { keyId: "abc" }), {
      fetch: fake.fetch,
    });
    expect(badFormat.secret).toBe("bad_key");
    expect(badFormat.warning).toContain("Key ID");
    expect(fake.calls.slice(calls).map((c) => c.path)).toEqual(["/auth/authorize"]);
  });

  it("reads the real Apple authorize page's error (as served 2026-12-23)", () => {
    const real = `<script type="application/json" class="boot_args">
    {"direct":{"urlContext":"","errorMessage":"Invalid client.","errorCode":"invalid_client"},"additional":{"formStyle":"eyebrow"}}
</script>`;
    expect(classifyAppleAuthorize(real)).toEqual({
      result: "invalid_client",
      message: "Invalid client.",
    });
    expect(
      classifyAppleAuthorize(
        '<script type="application/json" class="boot_args">{"direct":{"urlContext":""}}</script>',
      ),
    ).toEqual({
      result: "accepted",
      message: null,
    });
    expect(
      classifyAppleAuthorize(
        '<script type="application/json" class="boot_args">{"direct":{"errorCode":"server_error","errorMessage":"Try later."}}</script>',
      ),
    ).toEqual({ result: "unknown", message: "Try later." });
  });

  it("network trouble is 'unknown', never 'valid'", async () => {
    const fake = await createFakeApple();
    const result = await probeAppleSetup(probeInput(fake), { fetch: offline });
    expect(result).toMatchObject({ authorize: "unknown", secret: "unknown" });
    expect(result.warning).not.toBeNull();
  });

  it("proves removal: gone once the Services ID is removed and the key revoked", async () => {
    const fake = await createFakeApple();
    const args = {
      servicesId: SERVICES_ID,
      redirectUri: RETURN_URL,
      key: fake.settings(),
      now: fake.now,
    };
    expect(await probeAppleClientGone(args, { fetch: fake.fetch })).toEqual({
      gone: false,
      authorize: "accepted",
      secret: "valid",
    });
    // Revoking the key alone isn't "gone": the Services ID still starts sign-in.
    fake.revokeKey(fake.key.keyId);
    expect(await probeAppleClientGone(args, { fetch: fake.fetch })).toEqual({
      gone: false,
      authorize: "accepted",
      secret: "invalid_client",
    });
    fake.removeClient(SERVICES_ID);
    expect(await probeAppleClientGone(args, { fetch: fake.fetch })).toEqual({
      gone: true,
      authorize: "invalid_client",
      secret: "invalid_client",
    });
    expect(await probeAppleClientGone({ ...args, key: null }, { fetch: fake.fetch })).toEqual({
      gone: true,
      authorize: "invalid_client",
      secret: null,
    });
  });
});

describe("per-app probe", () => {
  it("valid for a bundle ID on the team, invalid_client for one Apple doesn't know; no redirect_uri sent", async () => {
    const fake = await createFakeApple();
    fake.registerClient({ clientId: BUNDLE_ID, kind: "app" });
    const key = fake.settings();
    expect(await probeAppleBundleId(key, BUNDLE_ID, { fetch: fake.fetch, now: fake.now })).toBe(
      "valid",
    );
    const call = fake.calls.at(-1);
    expect(call?.form.client_id).toBe(BUNDLE_ID);
    expect(call?.form.redirect_uri).toBeUndefined();
    expect(
      await probeAppleBundleId(key, "net.example.unknown", { fetch: fake.fetch, now: fake.now }),
    ).toBe("invalid_client");
    expect(
      await probeAppleBundleId({ ...key, keyId: "bad" }, BUNDLE_ID, { fetch: fake.fetch }),
    ).toBe("bad_key");
  });
});

describe("settings from the Worker env", () => {
  it("reads all four or nothing, and says which are missing", async () => {
    const fake = await createFakeApple();
    const s = fake.settings();
    const env = {
      APPLE_CLIENT_ID: ` ${s.servicesId} `,
      APPLE_TEAM_ID: s.teamId.toLowerCase(),
      APPLE_KEY_ID: s.keyId,
      APPLE_PRIVATE_KEY: s.privateKeyPem,
    };
    expect(readAppleSettings(env)).toEqual({ ...s, privateKeyPem: s.privateKeyPem.trim() });
    expect(readAppleSettings({ ...env, APPLE_KEY_ID: "" })).toBeNull();
    expect(missingAppleSettings({ APPLE_CLIENT_ID: "x" })).toEqual([
      "APPLE_TEAM_ID",
      "APPLE_KEY_ID",
      "APPLE_PRIVATE_KEY",
    ]);
  });
});

// ── Revoking ─────────────────────────────────────────────────────────────────────

async function addUser(db: D1Database, id: string, email: string) {
  const now = Date.now();
  await exec(
    db,
    "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    id,
    email,
    email,
    now,
    now,
  );
}

async function addAppleAccount(
  db: D1Database,
  userId: string,
  tokens: {
    accountId?: string;
    refreshToken?: string | null;
    accessToken?: string | null;
    idToken?: string | null;
  },
) {
  const now = Date.now();
  await exec(
    db,
    "INSERT INTO account (id, accountId, providerId, userId, accessToken, refreshToken, idToken, createdAt, updatedAt) VALUES (?, ?, 'apple', ?, ?, ?, ?, ?, ?)",
    crypto.randomUUID(),
    tokens.accountId ?? `001234.${crypto.randomUUID()}`,
    userId,
    tokens.accessToken ?? null,
    tokens.refreshToken ?? null,
    tokens.idToken ?? null,
    now,
    now,
  );
}

/** Signs in at the fake Apple for `clientId` and returns what Better Auth would store. */
async function signInAtApple(fake: FakeApple, clientId: string, redirectUri = RETURN_URL) {
  const code = fake.issueCode({
    clientId,
    redirectUri,
    sub: "001234.abc.0123",
    email: "p@example.com",
  });
  const secret = await appleClientSecret(fake.settings(), clientId, fake.now);
  const res = await fake.fetch(APPLE_TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: secret,
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    }).toString(),
  });
  const body: unknown = await res.json();
  const field = (name: string) =>
    typeof body === "object" && body !== null && name in body
      ? String(Object.entries(body).find(([k]) => k === name)?.[1])
      : "";
  return {
    refreshToken: field("refresh_token"),
    accessToken: field("access_token"),
    idToken: field("id_token"),
  };
}

function appleEnv(fake: FakeApple) {
  const s = fake.settings();
  return {
    APPLE_CLIENT_ID: s.servicesId,
    APPLE_TEAM_ID: s.teamId,
    APPLE_KEY_ID: s.keyId,
    APPLE_PRIVATE_KEY: s.privateKeyPem,
    BETTER_AUTH_SECRET: AUTH_SECRET,
  };
}

describe("revoking Apple tokens", () => {
  it("revokeAppleToken: Apple forgets the refresh token (and refreshing then fails)", async () => {
    const fake = await createFakeApple();
    const tokens = await signInAtApple(fake, SERVICES_ID);
    const clientSecret = await appleClientSecret(fake.settings(), SERVICES_ID, fake.now);
    await revokeAppleToken(
      {
        clientId: SERVICES_ID,
        clientSecret,
        token: tokens.refreshToken,
        tokenTypeHint: "refresh_token",
      },
      fake.fetch,
    );
    expect(fake.tokens.get(tokens.refreshToken)?.revoked).toBe(true);
    expect(
      await tokenError(fake, {
        client_id: SERVICES_ID,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
      }),
    ).toBe("invalid_grant");
  });

  it("revokeAppleToken throws when Apple refuses the client", async () => {
    const fake = await createFakeApple();
    const tokens = await signInAtApple(fake, SERVICES_ID);
    await expect(
      revokeAppleToken(
        {
          clientId: SERVICES_ID,
          clientSecret: "not-a-jwt",
          token: tokens.refreshToken,
          tokenTypeHint: "refresh_token",
        },
        fake.fetch,
      ),
    ).rejects.toThrow("invalid_client");
    expect(fake.tokens.get(tokens.refreshToken)?.revoked).toBe(false);
  });

  it("revokeAppleForUser revokes web and phone sign-ins with the client_id that got them", async () => {
    const fake = await createFakeApple();
    fake.registerClient({
      clientId: BUNDLE_ID,
      kind: "app",
      returnUrls: ["https://sport.example/cb"],
    });
    const { db } = fx;
    await addUser(db, "u1", "p@example.com");
    const web = await signInAtApple(fake, SERVICES_ID);
    const phone = await signInAtApple(fake, BUNDLE_ID, "https://sport.example/cb");
    await addAppleAccount(db, "u1", web);
    await addAppleAccount(db, "u1", phone);
    expect(idTokenAudience(phone.idToken)).toBe(BUNDLE_ID);

    const result = await revokeAppleForUser("u1", appleEnv(fake), {
      fetch: fake.fetch,
      now: fake.now,
    });

    expect(result).toEqual({ revoked: 2, skipped: 0 });
    expect(fake.tokens.get(web.refreshToken)?.revoked).toBe(true);
    expect(fake.tokens.get(phone.refreshToken)?.revoked).toBe(true);
    const revokes = fake.calls.filter((c) => c.path === "/auth/revoke");
    expect(revokes.map((c) => [c.form.client_id, c.form.token_type_hint])).toEqual([
      [SERVICES_ID, "refresh_token"],
      [BUNDLE_ID, "refresh_token"],
    ]);
    expect(revokes.map((c) => segment(c.form.client_secret, 1).sub)).toEqual([
      SERVICES_ID,
      BUNDLE_ID,
    ]);
  });

  it("falls back to the access token, skips an id_token-only phone sign-in, and needs no settings without rows", async () => {
    const fake = await createFakeApple();
    const { db } = fx;
    await addUser(db, "u1", "p@example.com");
    await addUser(db, "u2", "q@example.com");
    const web = await signInAtApple(fake, SERVICES_ID);
    await addAppleAccount(db, "u1", { accessToken: web.accessToken, idToken: web.idToken });
    await addAppleAccount(db, "u1", {
      idToken: await fake.idToken({ aud: SERVICES_ID, sub: "x" }),
    });

    expect(
      await revokeAppleForUser("u1", appleEnv(fake), { fetch: fake.fetch, now: fake.now }),
    ).toEqual({
      revoked: 1,
      skipped: 1,
    });
    expect(
      fake.calls.filter((c) => c.path === "/auth/revoke").map((c) => c.form.token_type_hint),
    ).toEqual(["access_token"]);
    expect(fake.tokens.get(web.accessToken)?.revoked).toBe(true);
    expect(await revokeAppleForUser("u2", {}, { fetch: fake.fetch })).toEqual({
      revoked: 0,
      skipped: 0,
    });
  });

  it("reads tokens Better Auth encrypted (account.encryptOAuthTokens)", async () => {
    const fake = await createFakeApple();
    const { db } = fx;
    await addUser(db, "u1", "p@example.com");
    const web = await signInAtApple(fake, SERVICES_ID);
    const encrypted = await symmetricEncrypt({ key: AUTH_SECRET, data: web.refreshToken });
    expect(encrypted).not.toContain(web.refreshToken);
    await addAppleAccount(db, "u1", { refreshToken: encrypted, idToken: web.idToken });

    await revokeAppleForUser("u1", appleEnv(fake), { fetch: fake.fetch, now: fake.now });
    expect(fake.tokens.get(web.refreshToken)?.revoked).toBe(true);
  });

  it("throws (so the delete path records it) when Apple isn't set up or refuses", async () => {
    const fake = await createFakeApple();
    const { db } = fx;
    await addUser(db, "u1", "p@example.com");
    const web = await signInAtApple(fake, SERVICES_ID);
    await addAppleAccount(db, "u1", web);

    await expect(revokeAppleForUser("u1", {}, { fetch: fake.fetch })).rejects.toThrow(
      "missing APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY",
    );
    fake.revokeKey(fake.key.keyId);
    await expect(
      revokeAppleForUser("u1", appleEnv(fake), { fetch: fake.fetch, now: fake.now }),
    ).rejects.toThrow("invalid_client");
  });

  it("also revokes the per-client tokens in apple_grant (web and phone share one account row)", async () => {
    const fake = await createFakeApple();
    fake.registerClient({
      clientId: BUNDLE_ID,
      kind: "app",
      returnUrls: ["https://sport.example/cb"],
    });
    const { db } = fx;
    await addUser(db, "u1", "p@example.com");
    const web = await signInAtApple(fake, SERVICES_ID);
    const phone = await signInAtApple(fake, BUNDLE_ID, "https://sport.example/cb");
    // The account row holds the latest sign-in (the phone's); apple_grant keeps one per client.
    await addAppleAccount(db, "u1", phone);
    const insert = "INSERT INTO apple_grant VALUES (?, ?, ?, ?)";
    await exec(
      db,
      insert,
      "u1",
      SERVICES_ID,
      await symmetricEncrypt({ key: AUTH_SECRET, data: web.refreshToken }),
      1,
    );
    await exec(db, insert, "u1", BUNDLE_ID, phone.refreshToken, 2);

    const result = await revokeAppleForUser("u1", appleEnv(fake), {
      fetch: fake.fetch,
      now: fake.now,
    });

    expect(result).toEqual({ revoked: 2, skipped: 0 }); // the phone's token once, not twice
    expect(fake.tokens.get(web.refreshToken)?.revoked).toBe(true);
    expect(fake.tokens.get(phone.refreshToken)?.revoked).toBe(true);
  });

  it("plugs into identity-lifecycle's provider revokers", async () => {
    const fake = await createFakeApple();
    const { db } = fx;
    await addUser(db, "u1", "p@example.com");
    const web = await signInAtApple(fake, SERVICES_ID);
    await addAppleAccount(db, "u1", web);
    const outcomes = await revokeProviders("u1", appleEnv(fake), [
      {
        provider: "apple",
        label: "Apple",
        revoke: async (userId, env) => {
          await revokeAppleForUser(userId, env, { fetch: fake.fetch, now: fake.now });
        },
      },
    ]);
    expect(outcomes).toEqual([{ provider: "apple", label: "Apple", ok: true, error: null }]);
    expect(fake.tokens.get(web.refreshToken)?.revoked).toBe(true);
  });
});

// ── Notifications ────────────────────────────────────────────────────────────────

describe("server-to-server notifications", () => {
  const AUDIENCES = [SERVICES_ID, BUNDLE_ID];
  const SUB = "001234.5b8f0c2e9d.0123";

  async function verify(
    fake: FakeApple,
    body: unknown,
    opts: { now?: number; audiences?: Array<string> } = {},
  ) {
    return verifyAppleNotification(body, {
      audiences: opts.audiences ?? AUDIENCES,
      jwks: appleJwks({ fetch: fake.fetch, now: () => fake.now }),
      now: opts.now ?? fake.now,
    });
  }

  it.each<AppleNotificationType>([
    "email-disabled",
    "email-enabled",
    "consent-revoked",
    "account-delete",
  ])("%s comes back typed", async (type) => {
    const fake = await createFakeApple();
    const email = type.startsWith("email-") ? "x7@privaterelay.appleid.com" : undefined;
    const sent = await fake.notification({
      type,
      sub: SUB,
      aud: SERVICES_ID,
      email,
      isPrivateEmail: email ? true : undefined,
    });
    const result = await verify(fake, sent.body);
    const iat = Math.floor(fake.now / 1000) * 1000;
    expect(result).toEqual({
      ok: true,
      event: {
        jti: sent.jti,
        type,
        sub: SUB,
        audience: SERVICES_ID,
        email: email ?? null,
        isPrivateEmail: email ? true : null,
        eventTime: iat,
        issuedAt: iat,
      },
    });
  });

  it("accepts the body as text or parsed, events as a string or an object, and a bundle ID audience", async () => {
    const fake = await createFakeApple();
    const sent = await fake.notification({
      type: "consent-revoked",
      sub: SUB,
      aud: BUNDLE_ID,
      eventsAsObject: true,
    });
    const parsed: unknown = JSON.parse(sent.body);
    const result = await verify(fake, parsed);
    expect(result.ok && result.event.audience).toBe(BUNDLE_ID);
  });

  it("refuses a kid Apple doesn't publish, a forged signature and a tampered payload", async () => {
    const fake = await createFakeApple();
    const unknownKid = await fake.notification({
      type: "account-delete",
      sub: SUB,
      aud: SERVICES_ID,
      forgeWithKid: "not-apple",
    });
    expect(await verify(fake, unknownKid.body)).toMatchObject({ ok: false, reason: "unknown_kid" });

    const publishedKid = fake.jwks().keys[0].kid;
    const forged = await fake.notification({
      type: "account-delete",
      sub: SUB,
      aud: SERVICES_ID,
      forgeWithKid: publishedKid,
    });
    expect(await verify(fake, forged.body)).toMatchObject({ ok: false, reason: "bad_signature" });

    const genuine = await fake.notification({ type: "email-enabled", sub: SUB, aud: SERVICES_ID });
    const [h, , s] = genuine.jwt.split(".");
    const evil = enc({
      ...segment(genuine.jwt, 1),
      events: JSON.stringify({ type: "account-delete", sub: "victim" }),
    });
    expect(await verify(fake, { payload: `${h}.${evil}.${s}` })).toMatchObject({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("refuses alg other than RS256, and malformed bodies", async () => {
    const fake = await createFakeApple();
    const hs = await fake.notification({
      type: "account-delete",
      sub: SUB,
      aud: SERVICES_ID,
      alg: "HS256",
    });
    expect(await verify(fake, hs.body)).toMatchObject({ ok: false, reason: "unsupported_alg" });
    const none = await fake.notification({
      type: "account-delete",
      sub: SUB,
      aud: SERVICES_ID,
      alg: "none",
    });
    expect(await verify(fake, none.body)).toMatchObject({ ok: false, reason: "unsupported_alg" });
    for (const body of ["", "{}", '{"payload":""}', '{"payload":"a.b"}', "not json", null, 42]) {
      expect(await verify(fake, body)).toMatchObject({ ok: false, reason: "malformed" });
    }
  });

  it("refuses another audience and another issuer", async () => {
    const fake = await createFakeApple();
    const other = await fake.notification({
      type: "account-delete",
      sub: SUB,
      aud: "com.someone.else",
    });
    expect(await verify(fake, other.body)).toMatchObject({ ok: false, reason: "wrong_audience" });
    const issuer = await fake.notification({
      type: "account-delete",
      sub: SUB,
      aud: SERVICES_ID,
      claims: { iss: "https://appleid.apple.com.evil" },
    });
    expect(await verify(fake, issuer.body)).toMatchObject({ ok: false, reason: "wrong_issuer" });
  });

  it("clock skew: iat up to 5 minutes ahead passes; further ahead or older than 7 days doesn't", async () => {
    const fake = await createFakeApple();
    const now = Math.floor(fake.now / 1000);
    const soon = await fake.notification({
      type: "email-enabled",
      sub: SUB,
      aud: SERVICES_ID,
      iat: now + 240,
    });
    expect((await verify(fake, soon.body)).ok).toBe(true);
    const future = await fake.notification({
      type: "email-enabled",
      sub: SUB,
      aud: SERVICES_ID,
      iat: now + 600,
    });
    expect(await verify(fake, future.body)).toMatchObject({
      ok: false,
      reason: "issued_in_future",
    });
    const old = await fake.notification({
      type: "email-enabled",
      sub: SUB,
      aud: SERVICES_ID,
      iat: now - APPLE_NOTICE_MAX_AGE_SECONDS - 60,
    });
    expect(await verify(fake, old.body)).toMatchObject({ ok: false, reason: "too_old" });
  });

  it("refuses a replay (D1 store), remembers only genuine notices, and prunes old ids", async () => {
    const fake = await createFakeApple();
    const { db } = fx;
    let clock = fake.now;
    const replay = d1AppleReplayStore(() => clock);
    const jwks = appleJwks({ fetch: fake.fetch, now: () => fake.now });
    const check = (body: string) =>
      verifyAppleNotification(body, { audiences: AUDIENCES, jwks, replay, now: fake.now });

    const sent = await fake.notification({ type: "account-delete", sub: SUB, aud: SERVICES_ID });
    expect((await check(sent.body)).ok).toBe(true);
    expect(await check(sent.body)).toMatchObject({ ok: false, reason: "replayed" });

    const forged = await fake.notification({
      type: "account-delete",
      sub: SUB,
      aud: SERVICES_ID,
      forgeWithKid: "x",
      jti: "forged-1",
    });
    expect((await check(forged.body)).ok).toBe(false);
    const count = async () =>
      Number((await row<{ n: number }>(db, "SELECT COUNT(*) AS n FROM apple_notice"))?.n);
    expect(await count()).toBe(1);

    clock += (APPLE_NOTICE_MAX_AGE_SECONDS + 2 * 86_400) * 1000;
    expect(await replay.remember("later", clock)).toBe(true);
    expect(await count()).toBe(1);
  });

  it("takes Apple's other spelling, account-deleted", async () => {
    const fake = await createFakeApple();
    const sent = await fake.notification({ type: "account-deleted", sub: SUB, aud: SERVICES_ID });
    const result = await verify(fake, sent.body);
    expect(result.ok && result.event.type).toBe("account-delete");
  });

  it("an event type Remy ID doesn't handle is reported as such (the endpoint still answers 200)", async () => {
    const fake = await createFakeApple();
    const sent = await fake.notification({ type: "something-new", sub: SUB, aud: SERVICES_ID });
    expect(await verify(fake, sent.body)).toMatchObject({ ok: false, reason: "unsupported_event" });
  });

  it("follows Apple's key rotation: an unknown kid fetches the key set again, at most once a minute", async () => {
    const fake = await createFakeApple();
    const jwks = appleJwks({ fetch: fake.fetch, now: () => fake.now });
    const check = (body: string) =>
      verifyAppleNotification(body, { audiences: AUDIENCES, jwks, now: fake.now });
    const keyFetches = () => fake.calls.filter((c) => c.path === "/auth/keys").length;

    expect(
      (
        await check(
          (await fake.notification({ type: "email-enabled", sub: SUB, aud: SERVICES_ID })).body,
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await check(
          (await fake.notification({ type: "email-enabled", sub: SUB, aud: SERVICES_ID })).body,
        )
      ).ok,
    ).toBe(true);
    expect(keyFetches()).toBe(1);

    fake.now += 61_000;
    await fake.rotateSigningKey({ dropOld: true });
    expect(
      (
        await check(
          (await fake.notification({ type: "email-enabled", sub: SUB, aud: SERVICES_ID })).body,
        )
      ).ok,
    ).toBe(true);
    expect(keyFetches()).toBe(2);

    // Garbage kids can't make Remy ID hammer Apple: one refetch a minute.
    const junk = await fake.notification({
      type: "email-enabled",
      sub: SUB,
      aud: SERVICES_ID,
      forgeWithKid: "junk",
    });
    await check(junk.body);
    await check(junk.body);
    expect(keyFetches()).toBe(2);
  });
});

describe("what Remy ID does about a notification", () => {
  const person = { userId: "u1", email: "p@example.com", isAdmin: false, otherProviders: 0 };
  const relay = { ...person, email: "x7@privaterelay.appleid.com" };

  it("email forwarding changes are only audited", () => {
    for (const type of ["email-disabled", "email-enabled"] as const) {
      expect(planAppleNotice(type, relay)).toMatchObject({
        unlink: false,
        signOut: false,
        disableIdentity: false,
      });
    }
    expect(planAppleNotice("email-disabled", relay).detail).toContain("won't arrive");
  });

  it("consent-revoked unlinks Apple and signs out; the identity stays", () => {
    expect(planAppleNotice("consent-revoked", relay)).toMatchObject({
      unlink: true,
      signOut: true,
      disableIdentity: false,
    });
  });

  it("account-delete disables (never deletes) the identity only when Apple was the only way in, never staff", () => {
    expect(planAppleNotice("account-delete", relay)).toMatchObject({
      unlink: true,
      signOut: true,
      disableIdentity: true,
    });
    expect(planAppleNotice("account-delete", person)).toMatchObject({
      disableIdentity: false,
      unlink: true,
    });
    expect(planAppleNotice("account-delete", { ...relay, otherProviders: 1 }).disableIdentity).toBe(
      false,
    );
    expect(planAppleNotice("account-delete", { ...relay, isAdmin: true }).disableIdentity).toBe(
      false,
    );
  });

  it("an Apple user with no Remy ID changes nothing", () => {
    expect(planAppleNotice("account-delete", null)).toMatchObject({
      unlink: false,
      disableIdentity: false,
    });
    expect(isApplePrivateRelayEmail("A@PrivateRelay.AppleID.com")).toBe(true);
    expect(isApplePrivateRelayEmail("a@example.com")).toBe(false);
  });
});

describe("the fake Apple itself", () => {
  it("never touches the network", async () => {
    const fake = await createFakeApple();
    await expect(fake.fetch("https://example.com/")).rejects.toThrow("never hit the network");
  });

  it("key: one PKCS#8 P-256 .p8 per key, like Apple's download", async () => {
    const fake = await createFakeApple();
    const key: AppleKey = fake.settings();
    expect(key.privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----\n")).toBe(true);
    expect(key.keyId).toMatch(/^[A-Z0-9]{10}$/);
    expect(fake.teamId).toMatch(/^[A-Z0-9]{10}$/);
  });
});
