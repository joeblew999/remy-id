// The Apple row of the setup checklist (server/lib/apple-setup.ts), shared by setup.status and
// `bun run doctor`: what is set, and whether the fake Apple accepts it.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { resetAppleCachesForTests } from "../server/lib/auth/apple";
import {
  APPLE_REQUIRED_NAMES,
  appleSetupFacts,
  appleSetupHealth,
  shortThumbprint,
} from "../server/lib/auth/apple-setup";
import { createFakeApple } from "./_fake-apple";

const RETURN_URL = "https://remy-id.example/api/auth/callback/apple";
const SERVICES_ID = "net.example.remy-id";
const BUNDLE_ID = "net.example.placeholder";

beforeEach(() => {
  resetAppleCachesForTests();
});

async function envFor(extra: Record<string, string> = {}) {
  const fake = await createFakeApple({ servicesId: SERVICES_ID, returnUrls: [RETURN_URL] });
  const s = fake.settings();
  return {
    fake,
    env: {
      APPLE_CLIENT_ID: s.servicesId,
      APPLE_TEAM_ID: s.teamId,
      APPLE_KEY_ID: s.keyId,
      APPLE_PRIVATE_KEY: s.privateKeyPem,
      ...extra,
    },
  };
}

describe("Apple setup facts", () => {
  it("not configured, partial (names what's missing), enabled with a thumbprint", async () => {
    expect((await appleSetupFacts({})).state).toBe("not_configured");
    const partial = await appleSetupFacts({ APPLE_CLIENT_ID: SERVICES_ID });
    expect(partial.state).toBe("partial");
    expect(partial.missingKeys).toEqual(["APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"]);
    expect(APPLE_REQUIRED_NAMES).toHaveLength(4);

    // The bundle IDs come from the "add app" registry (registryAppleBundleIds), never the env.
    const { env } = await envFor({ APPLE_BUNDLE_IDS: "net.example.ignored" });
    expect((await appleSetupFacts(env)).bundleIds).toEqual([]);
    const facts = await appleSetupFacts(env, [BUNDLE_ID]);
    expect(facts.state).toBe("enabled");
    expect(facts.bundleIds).toEqual([BUNDLE_ID]);
    expect(facts.problems).toEqual([]);
    expect(facts.thumbprint).toMatch(/^[\w-]{43}$/);
  });

  it("a key that can't sign is a problem before asking Apple", async () => {
    const { env } = await envFor({ APPLE_PRIVATE_KEY: "bm90IGEga2V5" });
    const facts = await appleSetupFacts(env);
    expect(facts.state).toBe("enabled");
    expect(facts.problems.join(" ")).toMatch(/key/i);
    const health = await appleSetupHealth(facts, { redirectUri: RETURN_URL, probe: true });
    expect(health.warning).toMatch(/key/i);
    expect(health.checks).toEqual([]);
  });
});

describe("Apple setup health", () => {
  it("accepted: detail names the key and apps; no warning", async () => {
    const { fake, env } = await envFor();
    fake.registerClient({ clientId: BUNDLE_ID, kind: "app" });
    const facts = await appleSetupFacts(env, [BUNDLE_ID]);
    const health = await appleSetupHealth(facts, {
      redirectUri: RETURN_URL,
      probe: true,
      fetch: fake.fetch,
      now: fake.now,
    });
    expect(health.warning).toBeNull();
    expect(health.detail).toBe(
      `key ${shortThumbprint(facts.thumbprint ?? "")} · 1 app · Apple accepts it`,
    );
    expect(health.checks.map((c) => [c.subject, c.ok])).toEqual([
      [SERVICES_ID, true],
      [BUNDLE_ID, true],
    ]);
  });

  it("an app Apple doesn't know, a revoked key, a missing return URL: each warns", async () => {
    const { fake, env } = await envFor();
    const facts = await appleSetupFacts(env, [BUNDLE_ID]);
    const ask = () =>
      appleSetupHealth(facts, {
        redirectUri: RETURN_URL,
        probe: true,
        fetch: fake.fetch,
        now: fake.now,
      });
    expect((await ask()).warning).toMatch(/refuses net\.example\.placeholder/);

    fake.registerClient({ clientId: BUNDLE_ID, kind: "app" });
    fake.revokeKey(fake.key.keyId);
    expect((await ask()).warning).toMatch(/rejects the client secret/);

    const other = await appleSetupHealth(facts, {
      redirectUri: "https://elsewhere.example/api/auth/callback/apple",
      probe: true,
      fetch: fake.fetch,
      now: fake.now,
    });
    expect(other.warning).toMatch(/return URL/);
  });

  it("anonymous callers: no request to Apple", async () => {
    const { fake, env } = await envFor();
    const health = await appleSetupHealth(await appleSetupFacts(env), {
      redirectUri: RETURN_URL,
      probe: false,
      fetch: fake.fetch,
    });
    expect(health.warning).toBeNull();
    expect(fake.calls).toEqual([]);
  });
});
