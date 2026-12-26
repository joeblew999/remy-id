// Atomic workspace mutex for commands that mutate Void's shared workspace files
// (`.void-wrangler.jsonc`, `void.lock.json`, `dist/`). Prevents two concurrent Void runs
// (e.g. `dev` + `deploy` or two `deploy`s) from silently corrupting each other.
//
// Uses `O_CREAT | O_EXCL` (`wx`) on `.remy-id/.void-workspace.lock` with PID liveness checks
// so a crashed process never leaves a permanently stuck lock.
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

const LockInfoSchema = z.object({
  pid: z.number().int().positive(),
  command: z.string(),
  startedAt: z.string(),
});
type LockInfo = z.infer<typeof LockInfoSchema>;

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function readLockInfo(lockPath: string): LockInfo | null {
  try {
    const parsed = LockInfoSchema.safeParse(JSON.parse(readFileSync(lockPath, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

export interface WorkspaceLock {
  readonly path: string;
  release(): void;
}

/**
 * Acquires the workspace lock for `root`. Returns `{ ok: true, lock }` or `{ ok: false, holder }`
 * if another live process currently holds it. Stale locks from dead PIDs are automatically cleared.
 */
export function acquireWorkspaceLock(
  root: string,
  command: string,
): { ok: true; lock: WorkspaceLock } | { ok: false; holder: string } {
  const lockPath = join(root, ".remy-id", ".void-workspace.lock");
  mkdirSync(dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      const info: LockInfo = {
        pid: process.pid,
        command,
        startedAt: new Date().toISOString(),
      };
      writeSync(fd, `${JSON.stringify(info)}\n`);
      closeSync(fd);
      let released = false;
      const release = () => {
        if (released) {
          return;
        }
        released = true;
        const current = readLockInfo(lockPath);
        if (current?.pid === process.pid) {
          try {
            unlinkSync(lockPath);
          } catch {
            // Already removed.
          }
        }
      };
      return { ok: true, lock: { path: lockPath, release } };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
      const existing = readLockInfo(lockPath);
      if (!existing || !isProcessAlive(existing.pid)) {
        try {
          unlinkSync(lockPath);
          continue;
        } catch {
          // Lost race with another process.
        }
      }
      const holder = existing
        ? `PID ${existing.pid} (${existing.command}, started ${existing.startedAt})`
        : "another process";
      return { ok: false, holder };
    }
  }
  return { ok: false, holder: "another concurrent process" };
}
