// The Apple wizard's import step (cli/apple-import.ts): the org account's values become the four
// settings src/lib/apple.ts reads, the key is stored as one line and never echoed, and what it
// produces works against the fake Apple.
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  appleKeyForStorage,
  expandHome,
  keyIdFromFileName,
  prepareAppleImport,
} from "../cli/apple-import";
import {
  appleKeyThumbprint,
  probeAppleSetup,
  readAppleSettings,
  resetAppleCachesForTests,
} from "../src/lib/apple";
import { createFakeApple } from "./_fake-apple";

const RETURN_URL = "https://remy-id.example/api/auth/callback/apple";
const disk = { exists: existsSync, read: (path: string) => readFileSync(path, "utf8") };

function writeKey(name: string, pem: string): string {
  const dir = mkdtempSync(join(tmpdir(), "remy-apple-"));
  const path = join(dir, name);
  writeFileSync(path, pem);
  return path;
}

beforeEach(() => {
  resetAppleCachesForTests();
});

describe("importing the org account's Apple values", () => {
  it("produces the four settings (plus bundle IDs), Apple accepts them, and the key never shows", async () => {
    const fake = await createFakeApple({ returnUrls: [RETURN_URL] });
    const path = writeKey(`AuthKey_${fake.key.keyId}.p8`, fake.key.privateKeyPem);

    const result = await prepareAppleImport(
      {
        teamId: fake.teamId.toLowerCase(),
        keyId: fake.key.keyId,
        p8Path: path,
        servicesId: " net.example.remy-id ",
        bundleIds: "net.example.placeholder, net.example.placeholder net.example.other",
      },
      disk,
    );

    if (!result.ok) {
      throw new Error(result.problems.join(" "));
    }
    const names = result.values.map(([name]) => name);
    expect(names).toEqual([
      "APPLE_CLIENT_ID",
      "APPLE_TEAM_ID",
      "APPLE_KEY_ID",
      "APPLE_PRIVATE_KEY",
      "APPLE_BUNDLE_IDS",
    ]);
    const env = Object.fromEntries(result.values);
    expect(env.APPLE_TEAM_ID).toBe(fake.teamId);
    expect(env.APPLE_BUNDLE_IDS).toBe("net.example.placeholder,net.example.other");
    expect(env.APPLE_PRIVATE_KEY).toMatch(/^[A-Za-z0-9+/]+=*$/); // one line, no PEM armour
    expect(result.thumbprint).toBe(await appleKeyThumbprint(fake.key.privateKeyPem));
    expect(result.warnings).toEqual([]);
    // What the wizard prints: names, thumbprint, warnings. Never the key.
    const printable = JSON.stringify({
      names,
      thumbprint: result.thumbprint,
      warnings: result.warnings,
    });
    expect(printable).not.toContain(fake.key.privateKeyPem.split("\n")[1].slice(0, 20));
    expect(printable).not.toContain(String(env.APPLE_PRIVATE_KEY).slice(0, 20));

    const settings = readAppleSettings(env);
    expect(settings).not.toBeNull();
    if (settings) {
      const probe = await probeAppleSetup(
        { settings, redirectUri: RETURN_URL, now: fake.now },
        { fetch: fake.fetch },
      );
      expect(probe.warning).toBeNull();
    }
  });

  it("refuses a missing file, a key that isn't P-256, and bad IDs, naming each", async () => {
    const fake = await createFakeApple();
    expect(
      await prepareAppleImport(
        {
          teamId: fake.teamId,
          keyId: fake.key.keyId,
          p8Path: "/nope/AuthKey.p8",
          servicesId: "net.example.remy-id",
        },
        disk,
      ),
    ).toEqual({ ok: false, problems: ["No file at /nope/AuthKey.p8."] });

    const notAKey = writeKey("AuthKey_ABCDEFGHIJ.p8", "hello");
    const bad = await prepareAppleImport(
      {
        teamId: "123",
        keyId: "ABCDEFGHIJ",
        p8Path: notAKey,
        servicesId: "remy id",
        bundleIds: "ok.example.app bad",
      },
      disk,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.problems.join(" ")).toMatch(/Team ID/);
      expect(bad.problems.join(" ")).toMatch(/Services ID/);
      expect(bad.problems.join(" ")).toMatch(/AuthKey_<KEY_ID>\.p8|Not a \.p8/);
      expect(bad.problems.join(" ")).toMatch(/Not bundle IDs: bad/);
      expect(bad.problems.join(" ")).not.toContain("hello");
    }
  });

  it("warns when the file is named for another key (Apple would refuse the secret)", async () => {
    const fake = await createFakeApple();
    const path = writeKey("AuthKey_ZZZZZZZZZZ.p8", fake.key.privateKeyPem);
    const result = await prepareAppleImport(
      {
        teamId: fake.teamId,
        keyId: fake.key.keyId,
        p8Path: path,
        servicesId: "net.example.remy-id",
      },
      disk,
    );
    expect(result.ok && result.warnings[0]).toContain("named for key ZZZZZZZZZZ");
  });

  it("helpers: ~ paths, AuthKey file names, one-line storage", async () => {
    expect(expandHome("~/Downloads/AuthKey_X.p8", "/Users/me")).toBe(
      "/Users/me/Downloads/AuthKey_X.p8",
    );
    expect(expandHome("'/tmp/a b.p8'")).toBe("/tmp/a b.p8");
    expect(keyIdFromFileName("/x/AuthKey_ab12cd34ef.p8")).toBe("AB12CD34EF");
    expect(keyIdFromFileName("/x/key.p8")).toBeNull();
    const fake = await createFakeApple();
    const stored = appleKeyForStorage(fake.key.privateKeyPem);
    expect(stored).not.toContain("\n");
    expect(appleKeyForStorage(stored ?? "")).toBe(stored);
    expect(appleKeyForStorage("nope")).toBeNull();
  });
});
