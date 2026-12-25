import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { router } from "../src/app/router";
import { DEFAULT_TARGET } from "../src/lib/deploy-targets";
import {
  decodeJwtExp,
  hasNonEmptyStringProp,
  parseGcpProjectNumber,
  providerDomains,
  providerRedirectUris,
  providerSecretNames,
  remyIdSite,
} from "../src/lib/setup-spec";
import {
  SETUP_ITEMS,
  SETUP_STATUS_LABEL,
  orderChecks,
  pairStatus,
  pickNextAction,
  setupCheck,
  setupProgress,
  tierCounts,
  removeCommand,
} from "../src/lib/setup-checklist";
import {
  APPLE_KEY_NAME,
  appleGuide,
  appleRemovalGuide,
  classifyGoogleTokenError,
  classifyGoogleAuthorize,
  googleAuthorizeProbeUrl,
  googleClientGone,
  googleClientIdFromUrl,
  googleClientsUrl,
  googleGuide,
  googleRemovalGuide,
  googleSecretWarning,
  googleProbeWarning,
  removalGuide,
  toNumberedSteps,
} from "../src/lib/setup-providers";
import { asSession } from "./_callers";
import { toBase64Url } from "./_bytes";
import { rows, setupTestEnv } from "./_env";

/** The remove note a setup item shows next to its Remove button ("" when it has none). */
function removeNoteOf(id: string): string {
  return SETUP_ITEMS.find((i) => i.id === id)?.removeNote ?? "";
}

const SITE = remyIdSite(DEFAULT_TARGET);

describe("setup-spec SSOT", () => {
  it("builds Google and Apple callback URLs and domains from canonical origins", () => {
    const google = providerRedirectUris("google", SITE);
    const apple = providerRedirectUris("apple", SITE);
    expect(google).toEqual(SITE.origins.map((o) => `${o}/api/auth/callback/google`));
    expect(apple).toEqual(SITE.origins.map((o) => `${o}/api/auth/callback/apple`));
    expect(providerDomains(SITE)).toEqual(SITE.origins.map((o) => new URL(o).host));
    expect(providerSecretNames("google")).toEqual(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
    // Apple keeps the key, not a client secret (src/lib/apple.ts mints those).
    expect(providerSecretNames("apple")).toEqual([
      "APPLE_CLIENT_ID",
      "APPLE_TEAM_ID",
      "APPLE_KEY_ID",
      "APPLE_PRIVATE_KEY",
    ]);
  });

  it("extracts public GCP project number, decodes JWT exp and reads non-empty strings safely", () => {
    expect(parseGcpProjectNumber("123456789012-example-client")).toBe("123456789012");
    expect(parseGcpProjectNumber("not-a-google-id")).toBeNull();

    const expSeconds = 2_000_000_000;
    const fakeHeader = toBase64Url(JSON.stringify({ alg: "ES256" }));
    const fakePayload = toBase64Url(JSON.stringify({ exp: expSeconds }));
    expect(decodeJwtExp(`${fakeHeader}.${fakePayload}.sig`)).toBe(expSeconds * 1000);
    expect(decodeJwtExp("not-a-jwt")).toBeNull();

    expect(hasNonEmptyStringProp({ key: "value" }, "key")).toBe(true);
    expect(hasNonEmptyStringProp({ key: "   " }, "key")).toBe(false);
    expect(hasNonEmptyStringProp({ key: 123 }, "key")).toBe(false);
    expect(hasNonEmptyStringProp(null, "key")).toBe(false);
  });
});

// CLI (`bun run doctor`) and Web (/admin/setup, MCP setup_status) build rows only through
// src/lib/setup-checklist.ts, so these invariants are what keeps the two aligned.
describe("setup-checklist SSOT (CLI ↔ Web alignment)", () => {
  it("defines unique ids in canonical order with required items first", () => {
    const ids = SETUP_ITEMS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      "email-otp",
      "core-secrets",
      "turnstile",
      "google",
      "apple",
      "mcp",
      "cli",
      "access",
      "docs-try",
      "alerts",
    ]);
    const firstOptional = SETUP_ITEMS.findIndex((item) => item.tier === "optional");
    expect(SETUP_ITEMS.slice(firstOptional).every((item) => item.tier === "optional")).toBe(true);
  });

  it("takes label, tier and fix command from the spec; ok rows carry no command", () => {
    expect(setupCheck("turnstile", "missing", "x")).toEqual({
      id: "turnstile",
      label: "Turnstile bot check",
      tier: "required",
      status: "missing",
      done: false,
      detail: "x",
      command: "bun run setup turnstile",
      removeVia: "terminal",
      removeCommand: "bun run setup turnstile -- --remove",
      restoreVia: "terminal",
    });
    expect(setupCheck("turnstile", "ok", "y").command).toBeNull();
    expect(setupCheck("apple", "warn", "z", "bun run setup apple -- --wizard").command).toBe(
      "bun run setup apple -- --wizard",
    );
    expect(Object.keys(SETUP_STATUS_LABEL)).toEqual(["ok", "missing", "drifted", "warn"]);
  });

  it("classifies id/secret pairs the same way for every caller", () => {
    const keys = ["A_ID", "A_SECRET"] as const;
    expect(pairStatus(keys, [true, true])).toEqual({ status: "ok", missing: [] });
    expect(pairStatus(keys, [true, false])).toEqual({ status: "drifted", missing: ["A_SECRET"] });
    expect(pairStatus(keys, [false, false]).status).toBe("missing");
  });

  it("picks the next action: required first, then warn > drifted > missing, then list order", () => {
    const rows = orderChecks([
      setupCheck("mcp", "missing", "no client"),
      setupCheck("google", "missing", "not configured"),
      setupCheck("apple", "warn", "JWT expires in 3d", "bun run setup apple -- --wizard"),
      setupCheck("email-otp", "ok", "always"),
      setupCheck("core-secrets", "ok", "in sync"),
      setupCheck("turnstile", "ok", "in sync"),
    ]);
    expect(rows.map((r) => r.id)).toEqual([
      "email-otp",
      "core-secrets",
      "turnstile",
      "google",
      "apple",
      "mcp",
    ]);
    expect(pickNextAction(rows)).toEqual({
      id: "apple",
      title: "Check Sign in with Apple",
      reason: "JWT expires in 3d",
      command: "bun run setup apple -- --wizard",
    });

    const withRequiredGap = rows.map((r) =>
      r.id === "turnstile" ? setupCheck("turnstile", "missing", "Not configured yet") : r,
    );
    expect(pickNextAction(withRequiredGap)?.id).toBe("turnstile");

    const allOk = rows.map((r) => setupCheck(r.id, "ok", "fine"));
    expect(pickNextAction(allOk)).toBeNull();
  });

  it("counts progress (required + social) and per-tier ready counts", () => {
    const rows = [
      setupCheck("email-otp", "ok", ""),
      setupCheck("core-secrets", "ok", ""),
      setupCheck("turnstile", "missing", ""),
      setupCheck("google", "ok", ""),
      setupCheck("apple", "missing", ""),
      setupCheck("mcp", "ok", ""),
    ];
    expect(setupProgress(rows)).toEqual({
      requiredCompleted: 2,
      requiredTotal: 3,
      optionalCompleted: 1,
      optionalTotal: 2,
    });
    expect(tierCounts(rows, "optional")).toEqual({ ready: 2, total: 3 });
  });
});

// Google/Apple guides: one definition drives both the CLI wizards and /admin/setup "Steps".
describe("setup-providers SSOT (wizard ↔ web guide)", () => {
  it("ends each guide with exactly one save step, and every browser step links or copies something", () => {
    for (const guide of [googleGuide(SITE), appleGuide(SITE)]) {
      expect(guide.filter((s) => s.kind === "save")).toHaveLength(1);
      expect(guide.at(-1)?.kind).toBe("save");
      for (const step of guide.filter((s) => s.kind === "browser")) {
        expect(step.actionUrl !== null || step.fields.length > 0).toBe(true);
      }
      expect(new Set(guide.map((s) => s.id)).size).toBe(guide.length);
    }
  });

  it("Google client step is a Web client with every canonical origin and redirect URI", () => {
    const client = googleGuide(SITE, { projectId: "remy-id-123" }).find(
      (s) => s.id === "google-client",
    );
    expect(client?.description).toContain("Web application");
    expect(client?.actionUrl).toContain("project=remy-id-123");
    const values = client?.fields.map((f) => f.value) ?? [];
    for (const v of [...SITE.origins, ...providerRedirectUris("google", SITE)]) {
      expect(values).toContain(v);
    }
  });

  it("Apple URIs step carries every domain and return URL", () => {
    const uris = appleGuide(SITE).find((s) => s.id === "apple-uris");
    const values = uris?.fields.map((f) => f.value) ?? [];
    for (const v of [...providerDomains(SITE), ...providerRedirectUris("apple", SITE)]) {
      expect(values).toContain(v);
    }
  });

  it("classifies Google's answer to the authorize request", () => {
    expect(classifyGoogleAuthorize("<title>Error 400: redirect_uri_mismatch</title>")).toBe(
      "redirect_uri_mismatch",
    );
    expect(
      classifyGoogleAuthorize("Error 401: invalid_client The OAuth client was not found."),
    ).toBe("invalid_client");
    expect(classifyGoogleAuthorize("<title>Sign in – Google accounts</title>")).toBe("accepted");
    expect(googleProbeWarning("accepted")).toBeNull();
    expect(googleProbeWarning("redirect_uri_mismatch")).toContain("Web application");
    expect(googleAuthorizeProbeUrl("id-1", "https://x.test/cb")).toContain(
      "redirect_uri=https%3A%2F%2Fx.test%2Fcb",
    );
  });
});

describe("setup remove rules (CLI ↔ Web ↔ MCP)", () => {
  it("lets the Worker remove what lives in D1 and sends secrets to the terminal: every item can go", () => {
    const via = Object.fromEntries(SETUP_ITEMS.map((item) => [item.id, item.removeVia]));
    expect(via).toEqual({
      "email-otp": "server",
      "core-secrets": "terminal",
      turnstile: "terminal",
      google: "terminal",
      apple: "terminal",
      mcp: "server",
      cli: "server",
      access: "terminal",
      "docs-try": "server",
      alerts: "terminal",
    });
    expect(removeCommand("google")).toBe("bun run setup google -- --remove");
    expect(removeCommand("mcp")).toBe("bun run setup mcp -- --remove");
    expect(removeCommand("email-otp")).toBe("bun run setup email-otp -- --remove");
    expect(removeCommand("docs-try")).toBe("bun run setup docs-try -- --remove");
    expect(removeCommand("core-secrets")).toBe("bun run setup secrets -- --remove");
    // The Worker never holds a token that could remove its own Access protection.
    expect(removeCommand("access")).toBe("bun run setup access -- --remove");
    expect(removeCommand("alerts")).toBe("bun run setup alerts -- --remove");
    // The email-code switch, the command line's client and the try-it page's client (no secret)
    // come back without a terminal; the rest need the secrets store (or, for mcp, the scopes
    // `bun run setup mcp` chooses).
    const restore = Object.fromEntries(SETUP_ITEMS.map((item) => [item.id, item.restoreVia]));
    expect(restore).toEqual({
      "email-otp": "server",
      "core-secrets": "terminal",
      turnstile: "terminal",
      google: "terminal",
      apple: "terminal",
      mcp: "terminal",
      cli: "server",
      access: "terminal",
      "docs-try": "server",
      alerts: "terminal",
    });
    for (const item of SETUP_ITEMS) {
      expect(item.removeNote.length, item.id).toBeGreaterThan(0);
      expect(item.restoreNote.length, item.id).toBeGreaterThan(0);
      expect(item.command, item.id).toMatch(/^bun run setup /);
      if (item.removeVia === "terminal") {
        const keys: Record<string, number> = { apple: 4, access: 3 };
        expect(item.removeKeys.length, item.id).toBe(keys[item.id] ?? 2);
      }
    }
  });

  it("numbers (01, 02, …) and marks browser steps and terminal steps in every provider guide", () => {
    expect(toNumberedSteps(googleGuide(SITE)).map((s) => s.number)).toEqual([
      "01",
      "02",
      "03",
      "04",
      "05",
    ]);
    for (const steps of [toNumberedSteps(googleGuide(SITE)), toNumberedSteps(appleGuide(SITE))]) {
      expect(steps.at(-1)?.actor).toBe("terminal");
      expect(steps.slice(0, -1).every((step) => step.actor === "browser")).toBe(true);
    }
  });
});

describe("Google secret probe", () => {
  it("reads Google's token-endpoint answer to a made-up code", () => {
    // Verified against Google: right secret → invalid_grant (400), wrong secret → invalid_client (401).
    expect(classifyGoogleTokenError("invalid_grant")).toBe("valid");
    expect(classifyGoogleTokenError("invalid_client")).toBe("invalid_client");
    expect(classifyGoogleTokenError("unauthorized_client")).toBe("invalid_client");
    expect(classifyGoogleTokenError(undefined)).toBe("unknown");
    expect(googleSecretWarning("valid")).toBeNull();
    expect(googleSecretWarning("invalid_client")).toContain("client secret");
  });
});

// Removal undoes what the setup guides created in the provider's console, so the wizard can be
// tested from a clean slate. One definition drives the CLI (`-- --remove`), Web and MCP.
describe("provider removal guides (CLI ↔ Web ↔ MCP)", () => {
  const CLIENT_ID = "377002961699-abc123.apps.googleusercontent.com";

  it("deletes the client the Google guide created, on its project's Clients page", () => {
    const guide = googleRemovalGuide(SITE, { clientId: CLIENT_ID });
    expect(guide.map((s) => s.kind)).toEqual(["browser", "remove"]);
    const [del, terminal] = guide;
    // Found by the same name the setup guide gives it, and by its ID when known.
    const created = googleGuide(SITE).find((s) => s.id === "google-client");
    expect(del.fields[0]).toEqual(created?.fields[0]);
    expect(del.fields).toContainEqual({ label: "Client ID", value: CLIENT_ID });
    // The console accepts the ID's project number, so this works when Google appended digits.
    expect(del.actionUrl).toBe(
      "https://console.cloud.google.com/auth/clients?project=377002961699",
    );
    expect(del.description).toContain("Restore deleted OAuth clients");
    expect(terminal.fields).toContainEqual({ label: "Run", value: removeCommand("google") });
    // Without a client ID: same step, found by name, default project.
    const unknown = googleRemovalGuide(SITE);
    expect(unknown[0].fields.map((f) => f.label)).toEqual(["Name"]);
    expect(unknown[0].actionUrl).toBe(googleClientsUrl());
    expect(googleClientsUrl()).toContain("project=remy-id");
  });

  it("removes the Services ID, revokes the key and turns off the primary App ID the Apple guide set up", () => {
    const guide = appleRemovalGuide(SITE, { servicesId: "net.example.remy-id" });
    expect(guide.map((s) => s.kind)).toEqual(["browser", "browser", "browser", "remove"]);
    const setup = appleGuide(SITE);
    const serviceStep = setup.find((s) => s.id === "apple-service-id");
    const keyStep = setup.find((s) => s.id === "apple-key");
    expect(guide[0].actionUrl).toBe(serviceStep?.actionUrl);
    expect(guide[0].fields).toContainEqual(serviceStep?.fields[0]);
    expect(guide[0].fields).toContainEqual({
      label: "Identifier",
      value: "net.example.remy-id",
    });
    expect(guide[1].actionUrl).toBe(keyStep?.actionUrl);
    expect(guide[1].fields).toEqual([{ label: "Key name", value: APPLE_KEY_NAME }]);
    expect(keyStep?.fields).toContainEqual({ label: "Key name", value: APPLE_KEY_NAME });
    // Everything the setup guide switched on comes off: the primary App ID (with its notification
    // endpoint) is the first thing the setup guide creates.
    const appIdStep = setup.find((s) => s.id === "apple-app-id");
    expect(guide[2].actionUrl).toBe(appIdStep?.actionUrl);
    expect(appIdStep?.fields).toContainEqual({
      label: "Server-to-Server Notification Endpoint",
      value: `https://${DEFAULT_TARGET.host}/api/auth/apple/notifications`,
    });
    expect(guide[3].fields).toContainEqual({ label: "Run", value: removeCommand("apple") });
  });

  it("has console steps only for google and apple, numbered with browser steps before the terminal", () => {
    for (const item of SETUP_ITEMS) {
      const steps = toNumberedSteps(removalGuide(SITE, item.id, { clientId: "x" }));
      if (item.id === "google" || item.id === "apple") {
        expect(steps.at(-1)?.actor, item.id).toBe("terminal");
        expect(
          steps.slice(0, -1).every((s) => s.actor === "browser"),
          item.id,
        ).toBe(true);
        expect(new Set(steps.map((s) => s.id)).size, item.id).toBe(steps.length);
        expect(item.removeVia).toBe("terminal");
      } else {
        expect(steps, item.id).toEqual([]);
      }
    }
  });

  it("says in every terminal item's note that the provider side goes too", () => {
    expect(removeNoteOf("google")).toContain("Deletes the OAuth client in Google Cloud");
    expect(removeNoteOf("google")).not.toContain("stays in Google Cloud");
    expect(removeNoteOf("apple")).toContain("revokes the Sign in with Apple key");
    expect(removeNoteOf("turnstile")).toContain("Turnstile widget");
  });
});

describe("Google deleted-client probe", () => {
  it("recognises a deleted client at the authorize URL before anything else", () => {
    expect(
      classifyGoogleAuthorize(
        "<title>Sign in - Google Accounts</title> Error 401: deleted_client The OAuth client was deleted.",
      ),
    ).toBe("deleted_client");
    expect(classifyGoogleAuthorize("The OAuth client was deleted.")).toBe("deleted_client");
    expect(googleProbeWarning("deleted_client")).toContain("Restore deleted OAuth clients");
    expect(classifyGoogleTokenError("deleted_client")).toBe("deleted_client");
    expect(googleSecretWarning("deleted_client")).toContain("deleted");
  });

  it("counts the client gone only when Google refuses it and no longer takes its secret", () => {
    expect(googleClientGone("deleted_client", "deleted_client")).toBe(true);
    expect(googleClientGone("deleted_client", null)).toBe(true);
    expect(googleClientGone("invalid_client", "invalid_client")).toBe(true);
    // Still propagating: the authorize URL refuses it but the token endpoint takes the secret.
    expect(googleClientGone("deleted_client", "valid")).toBe(false);
    expect(googleClientGone("accepted", "deleted_client")).toBe(false);
    expect(googleClientGone("unknown", null)).toBe(false);
    expect(googleClientGone("redirect_uri_mismatch", null)).toBe(false);
  });

  it("reads the client ID the live sign-in sends users to", () => {
    expect(googleClientIdFromUrl(googleAuthorizeProbeUrl("id-1.apps", "https://x.test/cb"))).toBe(
      "id-1.apps",
    );
    expect(googleClientIdFromUrl(null)).toBeNull();
    expect(googleClientIdFromUrl("not a url")).toBeNull();
  });
});

describe("setup.remove hands the console steps to Web and MCP", () => {
  const ADMIN = "admin@remy-id.test";
  const GOOGLE = {
    GOOGLE_CLIENT_ID: "377002961699-abc123.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "never-returned",
  };
  // Nothing changes on the Worker for terminal items, but the call is still audited at the door
  // (src/app/rpc.ts), so it runs on Void's local D1.
  const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN, ...GOOGLE });

  it("returns the terminal command plus the Google client to delete (never the secret)", async () => {
    const env = fx.env;
    const result = await call(
      router.setup.remove,
      { id: "google" },
      { context: asSession(ADMIN, env) },
    );
    expect(result.outcome).toBe("terminal");
    expect(result.command).toBe(removeCommand("google"));
    expect(result.steps.map((s) => s.actor)).toEqual(["browser", "terminal"]);
    expect(result.steps[0].fields).toContainEqual({
      label: "Client ID",
      value: env.GOOGLE_CLIENT_ID,
    });
    expect(JSON.stringify(result)).not.toContain(env.GOOGLE_CLIENT_SECRET);
    expect(await rows(fx.db, "SELECT action, target, status, detail FROM audit_log")).toEqual([
      { action: "setup.remove", target: "google", status: "success", detail: null },
    ]);
  });

  it("has no console steps for items without a provider side done by hand", async () => {
    for (const id of ["turnstile", "core-secrets"] as const) {
      const result = await call(router.setup.remove, { id }, { context: asSession(ADMIN, fx.env) });
      expect(result.steps, id).toEqual([]);
    }
  });
});
