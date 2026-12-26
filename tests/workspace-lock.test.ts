import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { acquireWorkspaceLock } from "../cli/lib/workspace-lock";

const dirs: Array<string> = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "remy-id-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("workspace lock (cli/lib/workspace-lock.ts)", () => {
  it("prevents two concurrent Void commands in the same checkout", () => {
    const root = tempRoot();
    const first = acquireWorkspaceLock(root, "bun run deploy");
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }

    const second = acquireWorkspaceLock(root, "bun run dev");
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.holder).toContain("bun run deploy");
    }

    first.lock.release();
    const third = acquireWorkspaceLock(root, "bun run dev");
    expect(third.ok).toBe(true);
    if (third.ok) {
      third.lock.release();
    }
  });

  it("reclaims a stale lock left behind by a dead PID", () => {
    const root = tempRoot();
    const lockDir = join(root, ".remy-id");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, ".void-workspace.lock"),
      JSON.stringify({ pid: 999_999, command: "dead", startedAt: "2026-01-01T00:00:00Z" }),
    );
    const acquired = acquireWorkspaceLock(root, "bun run deploy");
    expect(acquired.ok).toBe(true);
    if (acquired.ok) {
      acquired.lock.release();
    }
  });
});
