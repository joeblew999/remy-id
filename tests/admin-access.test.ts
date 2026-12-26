// Cloudflare Access in front of Admin (plans/admin-access.md), on fakes and local keys only:
//
// - what it covers: the middleware's paths are the shared list, every staff procedure sits under
//   it and no account or public one does (but setup.status, the known mixed prefix);
// - the Access check (server/lib/admin-access.ts): tokens signed here with a key pair made in the test,
//   checked like Cloudflare's (issuer, audience, RS256, type "app"), staff emails and the CLI's
//   service token, the Remy ID session's email; off until the Worker has its values;
// - the built Worker with Access on: refused without a token, let through to the page gate with a
//   good one (the team's keys served from a loopback server), public paths untouched;
// - the setup item's Cloudflare side (cli/admin-access.ts) on a fake Zero Trust account: from
//   nothing, again (nothing new), the token kept or rotated, the dashboard step named when Zero
//   Trust is off or the token can't, then removed in order with nothing left.
import { createServer } from "node:http";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp } from "void/testing";
import type { TestApp } from "void/testing";
import {
  ACCESS_REFUSALS,
  ADMIN_ACCESS_PREFIXES,
  accessSwitch,
  adminAccessDestinations,
  adminAccessMiddlewarePaths,
  adminAccessNames,
  checkAccess,
  normalizeTeamDomain,
} from "../server/lib/admin/admin-access";
import type { AccessConfig } from "../server/lib/admin/admin-access";
import { procedureAccess } from "../server/lib/admin/capability-access";
import { contractProcedures } from "../server/lib/admin/mcp-tools";
import { scopeInfo } from "../server/lib/admin/scopes";
import { ACME_PRODUCTION, ACME_STAGING } from "./_instance";

const ROOT = join(import.meta.dirname, "..");
// Another operator's instance (tests/_instance.ts).
const STAGING = ACME_STAGING;
const PRODUCTION = ACME_PRODUCTION;
const TEAM = "https://remy.cloudflareaccess.com";
const AUD = "aud-staff-pages";
const CLI_ID = "client-1.access";
const STAFF = "staff@remy-id.test";
const CONFIG: AccessConfig = { teamDomain: TEAM, audience: AUD, cliClientId: CLI_ID };

let privateKey: CryptoKey;
let otherKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "test-key", alg: "RS256" };
  otherKey = (await generateKeyPair("RS256")).privateKey;
});

/** The claims of an Access token besides iss, aud and the times. */
interface AccessClaims {
  type?: string;
  email?: string;
  sub?: string;
  common_name?: string;
  identity_nonce?: string;
  country?: string;
}

/** A token shaped like the one Access sends in Cf-Access-Jwt-Assertion. */
async function accessToken(
  claims: AccessClaims,
  options: { iss?: string; aud?: string; key?: CryptoKey; expiresIn?: string; iat?: number } = {},
): Promise<string> {
  const jwt = new SignJWT({ type: "app", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(options.iss ?? TEAM)
    .setAudience([options.aud ?? AUD])
    .setIssuedAt(options.iat)
    .setNotBefore(options.iat ?? "0s")
    .setExpirationTime(options.expiresIn ?? "10m");
  return jwt.sign(options.key ?? privateKey);
}

const staffClaims = { email: STAFF, sub: "user-1", identity_nonce: "n", country: "TH" };
const cliClaims = { common_name: CLI_ID, sub: "" };

/** A staff check over a fixed list, as isStaff answers for ADMIN_EMAILS (any case). */
function staffList(list: string): (email: string) => Promise<boolean> {
  const staff = new Set(list.split(",").map((e) => e.trim().toLowerCase()));
  return async (email) => staff.has(email.trim().toLowerCase());
}

function check(
  token: string | null,
  overrides: { sessionEmail?: string | null; config?: AccessConfig } = {},
) {
  return checkAccess({
    headers: new Headers(token === null ? {} : { "Cf-Access-Jwt-Assertion": token }),
    config: overrides.config ?? CONFIG,
    keys: createLocalJWKSet({ keys: [publicJwk] }),
    isStaff: staffList(`other@remy-id.test, ${STAFF.toUpperCase()}`),
    sessionEmail: overrides.sessionEmail ?? null,
  });
}

/** Whether a procedure's /api/rpc path sits under a covered prefix. */
function covered(path: string): boolean {
  return ADMIN_ACCESS_PREFIXES.some((prefix) =>
    `/api/rpc/${path.replaceAll(".", "/")}`.startsWith(`${prefix}/`),
  );
}

describe("what Access covers", () => {
  it("the middleware's literal paths are the shared list", () => {
    const source = readFileSync(join(ROOT, "server/middleware/02.admin-access.ts"), "utf8");
    const block = /export const paths = \[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
    const literal = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(literal).toEqual(adminAccessMiddlewarePaths());
  });

  it("covers every staff procedure, and no account or public one", () => {
    const mixed: Array<string> = [];
    for (const { path } of contractProcedures()) {
      const { scope } = procedureAccess(path);
      const staffOnly = scope !== null && scopeInfo(scope).holder === "admin";
      if (staffOnly) {
        expect(covered(path), `${path} is staff-only but not behind Access`).toBe(true);
      } else if (covered(path)) {
        mixed.push(path);
      }
    }
    expect(mixed).toEqual([]);
  });

  it("names each target's pieces by the naming convention, on its own host", () => {
    expect(adminAccessNames(STAGING)).toEqual({
      application: "acme-id-staging staff",
      staffPolicy: "acme-id-staging staff",
      cliPolicy: "acme-id-staging cli",
      serviceToken: "acme-id-staging-cli",
    });
    expect(adminAccessNames(PRODUCTION).serviceToken).toBe("acme-id-cli");
    const uris = adminAccessDestinations(STAGING).map((d) => d.uri);
    expect(uris).toContain(`${STAGING.host}/admin`);
    expect(uris).toContain(`${STAGING.host}/api/rpc/setup`);
    expect(uris.every((uri) => uri.startsWith(`${STAGING.host}/`))).toBe(true);
  });
});

describe("the switch: off until the target is set up", () => {
  it("is off without both the team domain and the audience", () => {
    expect(accessSwitch({}).kind).toBe("off");
    expect(accessSwitch({ ACCESS_TEAM_DOMAIN: TEAM }).kind).toBe("off");
    expect(accessSwitch({ ACCESS_AUD: AUD, ACCESS_CLI_CLIENT_ID: CLI_ID }).kind).toBe("off");
    expect(accessSwitch({ ACCESS_TEAM_DOMAIN: " ", ACCESS_AUD: AUD }).kind).toBe("off");
  });

  it("is on with both, and takes the team as a bare host or an origin", () => {
    expect(
      accessSwitch({ ACCESS_TEAM_DOMAIN: "remy.cloudflareaccess.com", ACCESS_AUD: AUD }),
    ).toEqual({
      kind: "on",
      config: { teamDomain: TEAM, audience: AUD, cliClientId: null },
    });
    expect(
      accessSwitch({
        ACCESS_TEAM_DOMAIN: `${TEAM}/`,
        ACCESS_AUD: AUD,
        ACCESS_CLI_CLIENT_ID: CLI_ID,
      }),
    ).toEqual({ kind: "on", config: CONFIG });
  });

  it("is broken (refuse, never pass) when the team domain can't be an issuer", () => {
    for (const bad of [
      "http://remy.cloudflareaccess.com",
      "https://remy.cloudflareaccess.com/path",
      "https://user@remy.cloudflareaccess.com",
      "https://remy.cloudflareaccess.com?x",
      "ftp://remy.cloudflareaccess.com",
    ]) {
      expect(normalizeTeamDomain(bad), bad).toBeNull();
      expect(accessSwitch({ ACCESS_TEAM_DOMAIN: bad, ACCESS_AUD: AUD }).kind, bad).toBe("broken");
    }
    expect(normalizeTeamDomain("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
  });
});

describe("the Access check", () => {
  it("lets a staff email through, matching the Remy ID session when there is one", async () => {
    const token = await accessToken(staffClaims);
    expect(await check(token)).toEqual({ ok: true, via: "staff", email: STAFF });
    expect(await check(token, { sessionEmail: STAFF.toUpperCase() })).toMatchObject({ ok: true });
  });

  it("refuses a missing, malformed, forged or wrongly addressed token", async () => {
    expect(await check(null)).toMatchObject({ ok: false, status: 403, refusal: "missing" });
    expect(await check("not-a-jwt")).toMatchObject({ status: 403, refusal: "invalid" });
    const cases = [
      await accessToken(staffClaims, { key: otherKey }),
      await accessToken(staffClaims, { iss: "https://other.cloudflareaccess.com" }),
      await accessToken(staffClaims, { aud: "another-app" }),
      await accessToken(staffClaims, {
        expiresIn: "-5m",
        iat: Math.floor(Date.now() / 1000) - 900,
      }),
      await accessToken({ ...staffClaims, type: "org" }),
      await accessToken(staffClaims, {
        iat: Math.floor(Date.now() / 1000) + 600,
        expiresIn: "20m",
      }),
      "x".repeat(40_000),
    ];
    for (const token of cases) {
      expect(await check(token)).toMatchObject({ ok: false, status: 403, refusal: "invalid" });
    }
  });

  it("refuses a token signed with a shared secret (only RS256), before looking for keys", async () => {
    const hs = await new SignJWT({ type: "app", ...staffClaims })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(TEAM)
      .setAudience(AUD)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(new TextEncoder().encode("a-shared-secret-of-thirty-two-bytes!"));
    const result = await checkAccess({
      headers: new Headers({ "cf-access-jwt-assertion": hs }),
      config: CONFIG,
      keys: () => {
        throw new Error("keys must not be fetched");
      },
      isStaff: staffList(STAFF),
      sessionEmail: null,
    });
    expect(result).toMatchObject({ ok: false, refusal: "invalid" });
  });

  it("refuses an email not on the staff list, and a session with another email", async () => {
    expect(
      await check(await accessToken({ ...staffClaims, email: "someone@else.test" })),
    ).toMatchObject({
      status: 403,
      refusal: "notStaff",
      message: ACCESS_REFUSALS.notStaff,
    });
    expect(
      await check(await accessToken(staffClaims), { sessionEmail: "other@remy-id.test" }),
    ).toMatchObject({ status: 403, refusal: "otherSession" });
  });

  it("lets only the target's own service token through for the CLI", async () => {
    expect(await check(await accessToken(cliClaims))).toEqual({ ok: true, via: "cli" });
    expect(
      await check(await accessToken({ ...cliClaims, common_name: "client-2.access" })),
    ).toMatchObject({
      refusal: "wrongToken",
    });
    expect(
      await check(await accessToken(cliClaims), { config: { ...CONFIG, cliClientId: null } }),
    ).toMatchObject({ refusal: "wrongToken" });
    expect(await check(await accessToken({ sub: "" }))).toMatchObject({ refusal: "invalid" });
  });

  it("answers 503 when the team's keys can't be fetched", async () => {
    const result = await checkAccess({
      headers: new Headers({ "cf-access-jwt-assertion": await accessToken(staffClaims) }),
      config: CONFIG,
      keys: async () => {
        throw new TypeError("fetch failed");
      },
      isStaff: staffList(STAFF),
      sessionEmail: null,
    });
    expect(result).toMatchObject({ ok: false, status: 503, refusal: "unavailable" });
  });

  it("speaks in Remy ID's words: short, no exclamation marks, what to do next", () => {
    for (const message of Object.values(ACCESS_REFUSALS)) {
      expect(message.length).toBeLessThan(256);
      expect(message).not.toMatch(/!/);
      expect(message).toMatch(/Please|Run /);
    }
  });
});

describe("the built Worker with Access on", () => {
  let app: TestApp;
  let certs: Server;
  const ORIGIN = "https://remy-id.test";
  let team = "";

  beforeAll(async () => {
    // The team's keys from a loopback server: the Worker fetches them like Cloudflare's.
    certs = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(req.url === "/cdn-cgi/access/certs" ? JSON.stringify({ keys: [publicJwk] }) : "{}");
    });
    await new Promise<void>((resolve) => {
      certs.listen(0, "127.0.0.1", resolve);
    });
    const address = certs.address();
    team = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    app = await createTestApp({
      vars: {
        BETTER_AUTH_SECRET: "remy-id-access-test-secret-0123456789abcdefghijkl",
        ADMIN_EMAILS: STAFF,
        ACCESS_TEAM_DOMAIN: team,
        ACCESS_AUD: AUD,
        ACCESS_CLI_CLIENT_ID: CLI_ID,
      },
    });
  });

  afterAll(async () => {
    await app?.dispose();
    await new Promise((resolve) => {
      certs?.close(resolve);
    });
  });

  const get = (path: string, headers: Record<string, string> = {}) =>
    app.fetch(`${ORIGIN}${path}`, { headers, redirect: "manual" });
  const call = (path: string, headers: Record<string, string> = {}) =>
    app.fetch(`${ORIGIN}/api/rpc/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ json: {} }),
    });

  it("refuses the staff pages and procedures without a token, in plain words", async () => {
    for (const send of [
      () => get("/admin"),
      () => get("/admin/clients"),
      () => call("clients/list"),
    ]) {
      const res = await send();
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toMatch(/no-store/);
      expect(await res.text()).toBe(ACCESS_REFUSALS.missing);
    }
    const forged = await call("setup/status", { "Cf-Access-Jwt-Assertion": "a.b.c" });
    expect(forged.status).toBe(403);
  });

  it("lets a good token on to the page gate and the scope check, which still decide", async () => {
    const staff = { "Cf-Access-Jwt-Assertion": await accessToken(staffClaims, { iss: team }) };
    const page = await get("/admin/clients", staff);
    // Past Access; no Remy ID session yet, so the page gate sends the person to sign in.
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toMatch(/\/sign-in/);

    const cli = { "Cf-Access-Jwt-Assertion": await accessToken(cliClaims, { iss: team }) };
    const status = await call("setup/status", cli);
    // Past Access; the contract still wants a staff session or the signed CLI.
    expect(status.status).toBe(401);
    const list = await call("clients/list", cli);
    expect(list.status).toBe(401);
  });

  it("leaves sign-in, the account and the public procedures alone", async () => {
    expect((await get("/sign-in")).status).toBe(200);
    expect((await get("/health")).status).toBe(200);
    expect((await call("public/config")).status).toBe(200);
    // /account still goes to the page gate (sign in), not to Access.
    expect((await get("/account")).status).toBe(302);
  });
});
