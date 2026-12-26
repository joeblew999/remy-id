// cli/lock-sender.ts: void.lock.json's sender follows the target that runs, so a production gate
// after a staging deploy never builds a production lock carrying staging's sender.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { alignLockSender } from "../cli/cloudflare/lock-sender";
import { ACME_PRODUCTION, ACME_STAGING } from "./_instance";

// Another operator's instance (tests/_instance.ts).
const PRODUCTION = ACME_PRODUCTION;
const STAGING = ACME_STAGING;

function lockWith(sender: string) {
  return {
    version: 1,
    source: { name: "remy-id" },
    resolved: { name: "remy-id", vars: { __VOID_EMAIL_FROM: sender } },
    text: "{}\n",
  };
}

describe("the lock's sender follows the target (alignLockSender)", () => {
  it("rewrites only resolved.vars.__VOID_EMAIL_FROM, and only when it differs", () => {
    const dir = mkdtempSync(join(tmpdir(), "remy-id-lock-"));
    try {
      const path = join(dir, "void.lock.json");
      writeFileSync(path, `${JSON.stringify(lockWith(STAGING.sender), null, 2)}\n`);
      expect(alignLockSender(dir, PRODUCTION)).toBe(true);
      const after = JSON.parse(readFileSync(path, "utf8"));
      expect(after).toEqual({ ...lockWith(PRODUCTION.sender) });
      expect(readFileSync(path, "utf8").endsWith("}\n")).toBe(true);
      expect(alignLockSender(dir, PRODUCTION)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a lock without a sender, or no lock, alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "remy-id-lock-"));
    try {
      expect(alignLockSender(dir, STAGING)).toBe(false);
      const path = join(dir, "void.lock.json");
      const bare = { version: 1, source: {}, resolved: { name: "remy-id" }, text: "{}\n" };
      writeFileSync(path, JSON.stringify(bare));
      expect(alignLockSender(dir, STAGING)).toBe(false);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(bare);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
