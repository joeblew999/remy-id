// The version and commit a build carries (server/lib/version.ts reads them): package.json's version,
// and the commit from REMY_ID_COMMIT (CI sets it) or `git rev-parse`. One reader for both builds:
// the Worker's (vite.config.ts `define`) and the remy-id binary's (cli/build-cli.ts `--define`).
// Node APIs only: vite.config.ts loads it under Node.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface BuildStamp {
  readonly version: string;
  readonly commit: string;
}

/** package.json's `version` in `root`; "0.0.0-dev" when it has none. */
export function packageVersion(root: string): string {
  const parsed: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const version =
    typeof parsed === "object" && parsed !== null && "version" in parsed ? parsed.version : null;
  return typeof version === "string" && version !== "" ? version : "0.0.0-dev";
}

/** The short commit of `root`'s checkout ("" outside git). */
export function gitCommit(root: string): string {
  const named = process.env.REMY_ID_COMMIT?.trim();
  if (named) {
    return named.slice(0, 12);
  }
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export function buildStamp(root: string): BuildStamp {
  return { version: packageVersion(root), commit: gitCommit(root) };
}

/** The identifiers src/lib/version.ts reads, as `define` takes them (JSON text). */
export function stampDefines(stamp: BuildStamp): Record<string, string> {
  return {
    __REMY_ID_VERSION__: JSON.stringify(stamp.version),
    __REMY_ID_COMMIT__: JSON.stringify(stamp.commit),
  };
}
