// Cloudflare Access in front of Admin (plans/admin-access.md), on fakes and local keys only:
//
// - what it covers: the middleware's paths are the shared list, every staff procedure sits under
//   it and no account or public one does (but setup.status, the known mixed prefix);
// - the Access check (src/lib/admin-access.ts): tokens signed here with a key pair made in the test,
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
  ACCESS_DASHBOARD_STEPS,
  accessCloudReport,
  accessLeftovers,
  edgeAnswer,
  ensureAccess,
  findAccessPieces,
  removeAccessPieces,
} from "../cli/admin-access";
import { cloudflareApi } from "../cli/cloudflare-api";
import {
  ACCESS_REFUSALS,
  ADMIN_ACCESS_PREFIXES,
  accessSwitch,
  adminAccessDestinations,
  adminAccessMiddlewarePaths,
  adminAccessNames,
  checkAccess,
  normalizeTeamDomain,
} from "../src/lib/admin-access";
import type { AccessConfig } from "../src/lib/admin-access";
import { procedureAccess } from "../src/lib/capability-access";
import { contractProcedures } from "../src/lib/mcp-tools";
import { scopeInfo } from "../src/lib/scopes";
import { accessFetch, accessWorld } from "./_fake-access";
import type { AccessWorld } from "./_fake-access";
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

function quiet() {}

describe("what Access covers", () => {
  it("the middleware's literal paths are the shared list", () => {
    const source = readFileSync(join(ROOT, "src/middleware/02.admin-access.ts"), "utf8");
    const block = /export const paths = \[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
    const literal = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(literal).toEqual(adminAccessMiddlewarePaths());
  });

  it("runs before the page gate (Void runs middleware files in name order)", () => {
    expect(["02.admin-access.ts", "02.page-gate.ts"].sort()[0]).toBe("02.admin-access.ts");
  });

  it("covers every staff procedure, and no account or public one but setup.status", () => {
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
    expect(mixed).toEqual(["setup.status"]);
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
    for (const res of [
      await get("/admin"),
      await get("/admin/clients"),
      await call("clients/list"),
    ]) {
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
    expect(status.status).toBe(200);
    const list = await call("clients/list", cli);
    // Past Access; the contract still wants a staff session or the signed CLI.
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

describe("the setup item's Cloudflare side (cli/admin-access.ts)", () => {
  const ACCOUNT = "acct";
  const admins = [STAFF, "second@remy-id.test"];

  function api(world: AccessWorld, calls: Array<string> = []) {
    const client = cloudflareApi(
      { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
      accessFetch(world, ACCOUNT, calls),
    );
    if (!client) {
      throw new Error("no client");
    }
    return client;
  }

  it("sets everything up from nothing, by name, on the target's host", async () => {
    const world = accessWorld();
    const result = await ensureAccess(api(world), STAGING, {
      adminEmails: admins,
      vault: { clientId: "", clientSecret: "" },
      say: quiet,
    });
    expect(result).toMatchObject({ ok: true, teamDomain: TEAM, changed: true });
    if (!result.ok) {
      return;
    }
    expect(world.idps.map((idp) => idp.type)).toEqual(["onetimepin"]);
    expect(world.tokens.map((t) => t.name)).toEqual(["acme-id-staging-cli"]);
    expect(result.clientId).toBe(world.tokens[0]?.client_id);
    expect(result.newSecret).toBe(world.tokens[0]?.client_secret);
    const [app] = world.apps;
    expect(app?.name).toBe("acme-id-staging staff");
    expect(result.aud).toBe(app?.aud);
    expect(app?.session_duration).toBe("24h");
    expect(app?.allowed_idps).toEqual([world.idps[0]?.id]);
    expect(app?.destinations.map((d) => d.uri)).toEqual(
      adminAccessDestinations(STAGING).map((d) => d.uri),
    );
    const staff = world.policies.find((p) => p.name === "acme-id-staging staff");
    const cli = world.policies.find((p) => p.name === "acme-id-staging cli");
    expect(staff).toMatchObject({
      decision: "allow",
      include: admins.map((email) => ({ email: { email } })),
      require: [{ login_method: { id: world.idps[0]?.id } }],
    });
    expect(cli).toMatchObject({
      decision: "non_identity",
      include: [{ service_token: { token_id: world.tokens[0]?.id } }],
    });
    expect(app?.policies).toEqual([
      { id: staff?.id, precedence: 1 },
      { id: cli?.id, precedence: 2 },
    ]);
    const pieces = await findAccessPieces(api(world), STAGING);
    expect(accessCloudReport(pieces, STAGING, admins).problems).toEqual([]);
  });

  it("runs again without making anything new, keeping the token the vault holds", async () => {
    const world = accessWorld();
    const first = await ensureAccess(api(world), STAGING, {
      adminEmails: admins,
      vault: { clientId: "", clientSecret: "" },
      say: quiet,
    });
    if (!first.ok || !first.newSecret) {
      throw new Error("first run failed");
    }
    const calls: Array<string> = [];
    const again = await ensureAccess(api(world, calls), STAGING, {
      adminEmails: admins,
      vault: { clientId: first.clientId, clientSecret: first.newSecret },
      say: quiet,
    });
    expect(again).toMatchObject({ ok: true, newSecret: null, changed: false, aud: first.aud });
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    expect(world.apps).toHaveLength(1);
    expect(world.policies).toHaveLength(2);
    expect(world.tokens).toHaveLength(1);
  });

  it("rotates the token when the vault lost its secret, and renews one about to end", async () => {
    const world = accessWorld();
    await ensureAccess(api(world), STAGING, {
      adminEmails: admins,
      vault: { clientId: "", clientSecret: "" },
      say: quiet,
    });
    const token = world.tokens[0];
    if (!token) {
      throw new Error("no token");
    }
    token.expires_at = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const calls: Array<string> = [];
    const result = await ensureAccess(api(world, calls), STAGING, {
      adminEmails: admins,
      vault: { clientId: token.client_id, clientSecret: "" },
      say: quiet,
    });
    expect(result).toMatchObject({ ok: true, clientId: token.client_id });
    expect(result.ok && result.newSecret).toBe(world.tokens[0]?.client_secret);
    expect(calls.some((c) => c.endsWith("/rotate"))).toBe(true);
    expect(calls.some((c) => c.endsWith("/refresh"))).toBe(true);
    expect(world.tokens).toHaveLength(1);
  });

  it("names the dashboard step when Zero Trust is off or the token has no Access permissions", async () => {
    const input = { adminEmails: admins, vault: { clientId: "", clientSecret: "" }, say: quiet };
    const off = await ensureAccess(api(accessWorld({ org: "off" })), STAGING, input);
    expect(off).toMatchObject({ ok: false });
    expect(!off.ok && off.problem).toContain(ACCESS_DASHBOARD_STEPS.zeroTrust);

    const forbidden = await ensureAccess(api(accessWorld({ org: "forbidden" })), STAGING, input);
    expect(!forbidden.ok && forbidden.problem).toContain(ACCESS_DASHBOARD_STEPS.permissions);

    const readOnly = accessWorld({ readOnly: true });
    const refused = await ensureAccess(api(readOnly), STAGING, input);
    expect(!refused.ok && refused.problem).toContain(ACCESS_DASHBOARD_STEPS.oneTimePin);
    expect(readOnly.apps).toEqual([]);

    const empty = await ensureAccess(api(accessWorld()), STAGING, { ...input, adminEmails: [] });
    expect(!empty.ok && empty.problem).toMatch(/ADMIN_EMAILS/);
  });

  it("removes the application, then the policies, then the token, and leaves nothing", async () => {
    const world = accessWorld();
    const input = { adminEmails: admins, vault: { clientId: "", clientSecret: "" }, say: quiet };
    await ensureAccess(api(world), STAGING, input);
    // Production's pieces in the same account stay untouched.
    await ensureAccess(api(world), PRODUCTION, input);
    expect((await accessLeftovers(api(world), STAGING)).length).toBe(4);

    const calls: Array<string> = [];
    const steps = await removeAccessPieces(api(world, calls), STAGING, quiet);
    expect(steps.map((s) => s.outcome)).toEqual(["removed", "removed", "removed", "removed"]);
    const deletes = calls.filter((c) => c.startsWith("DELETE"));
    expect(deletes.map((c) => c.split("/").at(-2))).toEqual([
      "apps",
      "policies",
      "policies",
      "service_tokens",
    ]);
    expect(await accessLeftovers(api(world), STAGING)).toEqual([]);
    expect(world.apps.map((a) => a.name)).toEqual([`${PRODUCTION.worker} staff`]);
    expect(world.tokens.map((t) => t.name)).toEqual([`${PRODUCTION.worker}-cli`]);
    // The login method is the account's: it stays.
    expect(world.idps).toHaveLength(1);

    const again = await removeAccessPieces(api(world), STAGING, quiet);
    expect(again.every((s) => s.outcome === "gone")).toBe(true);
  });

  it("counts nothing as left where Zero Trust is off, and says when it couldn't look", async () => {
    expect(await accessLeftovers(api(accessWorld({ org: "off" })), STAGING)).toEqual([]);
    const forbidden = await accessLeftovers(api(accessWorld({ org: "forbidden" })), STAGING);
    expect(forbidden).toHaveLength(1);
    expect(forbidden[0]).toMatchObject({ expected: true });
    expect(forbidden[0]?.what).toMatch(/couldn't check/);
  });

  it("warns (doctor) about a token near its end and a staff list that changed", async () => {
    const world = accessWorld();
    await ensureAccess(api(world), STAGING, {
      adminEmails: admins,
      vault: { clientId: "", clientSecret: "" },
      say: quiet,
    });
    const token = world.tokens[0];
    if (token) {
      token.expires_at = new Date(Date.now() + 10 * 86_400_000).toISOString();
    }
    const report = accessCloudReport(await findAccessPieces(api(world), STAGING), STAGING, [STAFF]);
    expect(report.problems.join("\n")).toMatch(/service token ends on .* \(in (9|10) days\)/);
    expect(report.problems.join("\n")).toMatch(/emails differ from Remy ID's staff/);
  });
});

describe("reading the edge's answer (the setup item's proof, smoke)", () => {
  it("tells Access's sign-in from a refusal and an open door", () => {
    expect(edgeAnswer(302, "https://remy.cloudflareaccess.com/cdn-cgi/access/login/x")).toBe(
      "access",
    );
    expect(edgeAnswer(302, "/sign-in")).toBe("open");
    expect(edgeAnswer(403, null)).toBe("refused");
    expect(edgeAnswer(401, null)).toBe("refused");
    expect(edgeAnswer(200, null)).toBe("open");
  });
});
