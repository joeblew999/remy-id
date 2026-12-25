// The preflight (plans/product.md stage 3, cli/preflight-checks.ts): before the walk changes
// anything, every API it uses answers the token, the zone is on the account and active, and Email
// Sending is available; a missing permission is named, with a link to Cloudflare's token form.
// Every check runs against the fake Cloudflare (cli/fake-cloudflare.ts), which refuses as Cloudflare
// does (HTTP 403, code 10000). No call leaves the process.
import { describe, expect, it } from "vite-plus/test";
import { cloudflareApi } from "../cli/cloudflare-api";
import type { CfApi } from "../cli/cloudflare-api";
import {
  PERMISSIONS,
  PERMISSION_IDS,
  classifyRefusal,
  permissionLabel,
  permissionsFor,
  tokenCreationUrl,
} from "../cli/cloudflare-permissions";
import type { PermissionId } from "../cli/cloudflare-permissions";
import { fakeCloudflare, fakeCloudflareWorld, permissionOf } from "../cli/fake-cloudflare";
import type { FakeCloudflareOptions, FakeCloudflareWorld } from "../cli/fake-cloudflare";
import { checkCloudflare, preflightLines } from "../cli/preflight-checks";
import type { PreflightCredential, PreflightReport } from "../cli/preflight-checks";
import { ACME_STAGING } from "./_instance";

const ACCOUNT = "fake-account";

function fake(options: FakeCloudflareOptions = {}, token = "fake-token") {
  const world = fakeCloudflareWorld(options);
  const handler = fakeCloudflare(world);
  const fetchImpl = async (input: string, init?: RequestInit) => handler(new Request(input, init));
  const api = cloudflareApi(
    { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
    fetchImpl,
  );
  if (!api) {
    throw new Error("cloudflareApi gave nothing");
  }
  return { world, api };
}

const without = (...ids: Array<PermissionId>) =>
  new Set(PERMISSION_IDS.filter((id) => !ids.includes(id)));

async function preflight(
  api: CfApi,
  options: { access?: boolean; credential?: PreflightCredential } = {},
): Promise<PreflightReport> {
  return checkCloudflare(api, {
    target: ACME_STAGING,
    access: options.access ?? false,
    credential: options.credential ?? { kind: "api-token" },
  });
}

const statusOf = (report: PreflightReport, id: string) =>
  report.checks.find((check) => check.id === id)?.status;

const lines = (report: PreflightReport) =>
  preflightLines(report, {
    rerun: "bun run preflight -- --target staging",
    tokenPlace: ".remy-id/staging.env",
  }).join("\n");

/** Only reads: the preflight never changes anything. */
function onlyReads(world: FakeCloudflareWorld) {
  expect(world.calls.filter((call) => call.method !== "GET")).toEqual([]);
}

describe("the preflight with a token that has everything", () => {
  it("is ready: a user token, the account, every API, the zone, Email Sending", async () => {
    const { world, api } = fake();
    const report = await preflight(api);
    expect(report.ready, lines(report)).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.tokenUrl).toBeNull();
    expect(report.checks.find((check) => check.id === "token")?.detail).toContain(
      "a user API token",
    );
    for (const id of ["account", "workers-scripts", "workers-kv", "d1", "queues", "turnstile"]) {
      expect(statusOf(report, id), id).toBe("ok");
    }
    for (const id of ["zone", "dns", "workers-routes", "email-sending"]) {
      expect(statusOf(report, id), id).toBe("ok");
    }
    // Access is checked only when the walk sets it up.
    expect(statusOf(report, "access")).toBe("skipped");
    expect(world.calls.some((call) => call.path.includes("/access/"))).toBe(false);
    expect(lines(report)).toContain("Ready: the token reaches everything the walk uses.");
    onlyReads(world);
  });

  it("takes an account-owned token: verified at the account's endpoint", async () => {
    const { world, api } = fake({ tokens: { "acct-token": { kind: "account" } } }, "acct-token");
    const report = await preflight(api);
    expect(report.ready, lines(report)).toBe(true);
    expect(report.checks[0]?.detail).toContain("an account API token");
    expect(world.calls.map((call) => call.path)).toContain(`/accounts/${ACCOUNT}/tokens/verify`);
    onlyReads(world);
  });

  it("takes a CLI login's OAuth token, which no verify endpoint knows: the reads are its check", async () => {
    const { world, api } = fake({ tokens: { "oauth-token": { kind: "oauth" } } }, "oauth-token");
    const report = await preflight(api, { credential: { kind: "login", source: "wrangler" } });
    expect(report.ready, lines(report)).toBe(true);
    expect(report.checks[0]?.detail).toContain("wrangler login");
    expect(world.calls.some((call) => call.path.endsWith("/tokens/verify"))).toBe(false);
  });

  it("checks Access's three permissions and Zero Trust when the walk sets Access up", async () => {
    const { api } = fake({ zeroTrust: true });
    const report = await preflight(api, { access: true });
    expect(report.ready, lines(report)).toBe(true);
    for (const id of ["access-organizations", "access-apps", "access-service-tokens"]) {
      expect(statusOf(report, id), id).toBe("ok");
    }
    expect(report.needed.map((p) => p.id)).toEqual([...PERMISSION_IDS]);
  });
});

describe("the preflight with a token that isn't enough", () => {
  it("names each missing permission and links to a form with everything the walk needs", async () => {
    const { world, api } = fake({
      tokens: { "fake-token": { permissions: without("d1", "dns") } },
    });
    const report = await preflight(api);
    expect(report.ready).toBe(false);
    expect(report.missing.map((p) => p.id)).toEqual(["d1", "dns"]);
    expect(statusOf(report, "d1")).toBe("missing");
    expect(statusOf(report, "dns")).toBe("missing");
    expect(statusOf(report, "workers-scripts")).toBe("ok");
    // Cloudflare's own refusal, quoted.
    expect(report.checks.find((check) => check.id === "d1")?.detail).toContain(
      "HTTP 403: Authentication error",
    );
    // The link fills in every permission a new token needs, not only the missing ones.
    expect(report.tokenUrl).toBe(
      tokenCreationUrl(permissionsFor({ access: false }), {
        account: ACCOUNT,
        name: `Remy ID ${ACME_STAGING.worker}`,
      }),
    );
    const text = lines(report);
    expect(text).toContain("Not ready. Nothing was changed.");
    expect(text).toContain(
      "The token is missing these 2 permissions: Account → D1 → Edit, Zone → DNS → Edit.",
    );
    expect(text).toContain(report.tokenUrl);
    expect(text).toContain(`Add ${permissionLabel(PERMISSIONS.turnstile)} by hand`);
    expect(text).toContain(`you may narrow them to ${ACME_STAGING.zone}`);
    expect(text).toContain("or put CLOUDFLARE_API_TOKEN=… in .remy-id/staging.env.");
    expect(text).toContain("Run it again: bun run preflight -- --target staging");
    onlyReads(world);
  });

  it("can't see the zone without Zone Read: says both causes, and skips the zone's reads", async () => {
    const { api } = fake({ tokens: { "fake-token": { permissions: without("zone") } } });
    const report = await preflight(api);
    expect(report.ready).toBe(false);
    expect(report.missing.map((p) => p.id)).toEqual(["zone"]);
    const zone = report.checks.find((check) => check.id === "zone");
    expect(zone?.detail).toContain(`no zone ${ACME_STAGING.zone}`);
    expect(zone?.detail).toContain("Zone → Zone → Read");
    for (const id of ["dns", "workers-routes", "email-sending"]) {
      expect(statusOf(report, id), id).toBe("skipped");
    }
  });

  it("finds a zone that isn't active, or is on another account", async () => {
    const pending = await preflight(
      fake({ zones: { [ACME_STAGING.zone]: { status: "pending" } } }).api,
    );
    expect(pending.ready).toBe(false);
    expect(statusOf(pending, "zone")).toBe("problem");
    expect(pending.checks.find((c) => c.id === "zone")?.detail).toContain("the zone is pending");
    expect(pending.missing).toEqual([]);

    const elsewhere = await preflight(
      fake({ zones: { [ACME_STAGING.zone]: { account: "another-account" } } }).api,
    );
    expect(elsewhere.ready).toBe(false);
    expect(elsewhere.checks.find((c) => c.id === "zone")?.detail).toContain(
      "another Cloudflare account",
    );
  });

  it("says when Email Sending isn't available on the account (Workers Paid), not a permission", async () => {
    const { api } = fake({ emailSending: "not-entitled" });
    const report = await preflight(api);
    expect(report.ready).toBe(false);
    expect(statusOf(report, "email-sending")).toBe("problem");
    expect(report.missing).toEqual([]);
    expect(report.tokenUrl).toBeNull();
    const detail = report.checks.find((c) => c.id === "email-sending")?.detail ?? "";
    expect(detail).toContain("Workers Paid");
    expect(detail).toContain(`https://dash.cloudflare.com/?to=/${ACCOUNT}/workers/plans`);
  });

  it("stops at a token Cloudflare doesn't accept, or one that is disabled", async () => {
    const { world, api } = fake({}, "not-a-token");
    const unknown = await preflight(api);
    expect(unknown.ready).toBe(false);
    expect(unknown.checks).toHaveLength(1);
    expect(unknown.checks[0]?.detail).toContain("doesn't accept CLOUDFLARE_API_TOKEN");
    // Both endpoints were asked, and nothing after them.
    expect(world.calls.map((call) => call.path)).toEqual([
      "/user/tokens/verify",
      `/accounts/${ACCOUNT}/tokens/verify`,
    ]);
    expect(unknown.tokenUrl).not.toBeNull();

    const disabled = await preflight(
      fake({ tokens: { "fake-token": { status: "disabled" } } }).api,
    );
    expect(disabled.ready).toBe(false);
    expect(disabled.checks[0]?.detail).toContain("disabled");
  });

  it("names a token that can't use the account", async () => {
    const { api } = fake({ account: "the-token-account" });
    const report = await preflight(api);
    expect(report.ready).toBe(false);
    expect(report.checks.find((c) => c.id === "account")?.detail).toContain(
      `can't use account ${ACCOUNT}`,
    );
  });

  it("with Access chosen, names Access's missing permissions and Zero Trust off", async () => {
    const refused = await preflight(
      fake({
        zeroTrust: true,
        tokens: { "fake-token": { permissions: without("access-service-tokens") } },
      }).api,
      { access: true },
    );
    expect(refused.missing.map((p) => p.id)).toEqual(["access-service-tokens"]);
    expect(refused.tokenUrl).toContain("access_service_token");

    const off = await preflight(fake({ zeroTrust: false }).api, { access: true });
    expect(off.ready).toBe(false);
    expect(statusOf(off, "access-organizations")).toBe("problem");
    expect(off.checks.find((c) => c.id === "access-organizations")?.detail).toContain(
      "Turn on Zero Trust",
    );
  });

  it("for a login, says the login lacks them and that an API token takes its place", async () => {
    const { api } = fake(
      {
        tokens: { "oauth-token": { kind: "oauth", permissions: without("dns") } },
      },
      "oauth-token",
    );
    const report = await preflight(api, { credential: { kind: "login", source: "wrangler" } });
    const text = lines(report);
    expect(text).toContain("Your wrangler login is missing this permission: Zone → DNS → Edit.");
    expect(text).toContain("an API token is used instead of the login");
  });
});

describe("the permissions and the token form (cli/cloudflare-permissions.ts)", () => {
  it("builds Cloudflare's token template URL: permissionGroupKeys as encoded JSON, the account, a name", () => {
    const url = new URL(
      tokenCreationUrl([PERMISSIONS["workers-scripts"], PERMISSIONS.zone, PERMISSIONS.turnstile], {
        account: "abc",
        name: "Remy ID acme-id",
      }),
    );
    expect(url.origin).toBe("https://dash.cloudflare.com");
    expect(url.searchParams.get("to")).toBe("/abc/api-tokens");
    expect(url.searchParams.get("name")).toBe("Remy ID acme-id");
    // Turnstile has no documented key: left for the person to add.
    expect(JSON.parse(url.searchParams.get("permissionGroupKeys") ?? "")).toEqual([
      { key: "workers_scripts", type: "edit" },
      { key: "zone", type: "read" },
    ]);
    // Without an account the dashboard asks which one.
    expect(new URL(tokenCreationUrl([], { account: null, name: "x" })).searchParams.get("to")).toBe(
      "/:account/api-tokens",
    );
  });

  it("asks Access's permissions only when the walk sets Access up", () => {
    const plain = permissionsFor({ access: false }).map((p) => p.id);
    expect(plain).not.toContain("access-apps");
    expect(permissionsFor({ access: true }).map((p) => p.id)).toEqual([...PERMISSION_IDS]);
  });

  it("tells a refusal from a missing entitlement", () => {
    expect(classifyRefusal({ status: 403, codes: [10_000] })).toBe("permission");
    expect(classifyRefusal({ status: 401, codes: [] })).toBe("permission");
    expect(classifyRefusal({ status: 403, codes: [10_105] })).toBe("entitlement");
    expect(classifyRefusal({ status: 400, codes: [2036] })).toBe("entitlement");
    expect(classifyRefusal({ status: 500, codes: [] })).toBe("other");
  });

  it("the fake refuses each permission's routes, so every probe is proven against a refusal", async () => {
    for (const id of PERMISSION_IDS) {
      const { api } = fake({
        zeroTrust: true,
        tokens: { "fake-token": { permissions: without(id) } },
      });
      const report = await preflight(api, { access: true });
      expect(
        report.missing.map((p) => p.id),
        id,
      ).toEqual([id]);
    }
    expect(permissionOf(`/accounts/${ACCOUNT}/d1/database`, ACCOUNT)).toBe("d1");
    expect(permissionOf("/zones/z/dns_records", ACCOUNT)).toBe("dns");
    expect(permissionOf("/user/tokens/verify", ACCOUNT)).toBeNull();
  });
});
