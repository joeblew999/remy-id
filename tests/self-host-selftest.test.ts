// The self-host selftest's own rules (cli/self-host-selftest.ts): its options, the later releases it
// makes, and the check that a release bundle carries nothing of the instance that built it.
import { describe, expect, it } from "vite-plus/test";
import { WorkerBundleSchema } from "../cli/bundle";
import {
  SELFTEST_SERVICE,
  bundleLeaks,
  laterBundle,
  nextPatch,
  parseSelftestOptions,
} from "../cli/self-host-selftest";
import { deriveTarget } from "../src/lib/deploy-targets";
import { APPLE_CODE_TOKEN_TYPE } from "../src/lib/grant-types";
import { INSTANCE } from "../src/lib/instance";
import { REMY_ID_EVENT_TYPE_BASE } from "../src/lib/security-event-types";

// ASCII only, as every text here is.
const b64 = (text: string) => btoa(text);

function bundleWith(moduleText: string, assetText = "<html></html>") {
  return WorkerBundleSchema.parse({
    format: 1,
    version: "0.1.0",
    commit: "abc",
    upgradeFrom: null,
    script: {
      mainModule: "index.js",
      compatibilityDate: "2026-12-01",
      compatibilityFlags: [],
      bindings: [],
      observability: null,
      assetsConfig: {},
    },
    triggers: {
      crons: [],
      workersDev: true,
      previewUrls: false,
      customDomain: true,
      consumers: [],
    },
    modules: [
      { name: "index.js", contentType: "application/javascript+module", content: b64(moduleText) },
    ],
    assets: [
      {
        path: "/index.html",
        hash: "0".repeat(32),
        size: assetText.length,
        contentType: "text/html",
        content: b64(assetText),
      },
    ],
    migrations: [{ name: "1_a.sql", sql: "CREATE TABLE a (id integer);", upgradeFrom: null }],
  });
}

describe("the self-host selftest", () => {
  it("takes the fake by default, --real on purpose, and a bundle only with its binary", () => {
    expect(parseSelftestOptions([])).toEqual({
      real: false,
      keep: false,
      bundle: null,
      binary: null,
    });
    expect(parseSelftestOptions(["--real", "--keep"])).toMatchObject({ real: true, keep: true });
    expect(parseSelftestOptions(["--bundle", "b.gz", "--binary", "remy-id"])).toMatchObject({
      bundle: "b.gz",
      binary: "remy-id",
    });
    expect(parseSelftestOptions(["--bundle", "b.gz"])).toContain("go together");
    expect(parseSelftestOptions(["--binary"])).toContain("takes a file");
    expect(parseSelftestOptions(["--target", "staging"])).toContain("unknown option");
  });

  it("never names one of this instance's Workers as its throwaway", () => {
    const ours = INSTANCE.environments.map((e) => deriveTarget(e.name).worker);
    expect(ours).not.toContain(SELFTEST_SERVICE);
    expect(ours).not.toContain(`${SELFTEST_SERVICE}-staging`);
  });

  it("makes later releases: the next patch, one migration more, its floor", () => {
    expect(nextPatch("0.1.0")).toBe("0.1.1");
    expect(nextPatch("1.9.9")).toBe("1.9.10");
    const later = laterBundle(bundleWith("x"), "0.1.1", {
      name: "2_b.sql",
      sql: "CREATE TABLE b (id integer);",
      upgradeFrom: "0.1.0",
    });
    expect(later.version).toBe("0.1.1");
    expect(later.upgradeFrom).toBe("0.1.0");
    expect(later.migrations.map((m) => m.name)).toEqual(["1_a.sql", "2_b.sql"]);
  });

  it("finds this instance's names and ids in a bundle, but not the shared protocol identifiers", () => {
    const forbidden = [INSTANCE.domain, "856ec34a-0000-0000-0000-000000000000"];
    expect(bundleLeaks(bundleWith(`fetch("https://x.${INSTANCE.domain}/")`), forbidden)).toEqual([
      INSTANCE.domain,
    ]);
    expect(
      bundleLeaks(bundleWith("ok", "id 856ec34a-0000-0000-0000-000000000000"), forbidden),
    ).toEqual(["856ec34a-0000-0000-0000-000000000000"]);
    const shared = `${REMY_ID_EVENT_TYPE_BASE}identity-merged ${APPLE_CODE_TOKEN_TYPE}`;
    expect(bundleLeaks(bundleWith(shared), forbidden)).toEqual([]);
  });
});
