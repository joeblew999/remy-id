// `bun cli/release-notes.ts <version>`: the CHANGELOG.md section of one release, for the GitHub
// release's notes (.github/workflows/release.yml). Fails when the changelog has no section for it:
// a release always says what changed and how to upgrade.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The body of `## [<version>]` (up to the next `## `), or null when there is none. */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  if (start < 0) {
    return null;
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  const body = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
  return body === "" ? null : body;
}

if (import.meta.main) {
  const version = (process.argv[2] ?? "").replace(/^v/, "");
  const changelog = readFileSync(join(import.meta.dir, "..", "..", "CHANGELOG.md"), "utf8");
  const section = version ? changelogSection(changelog, version) : null;
  if (!section) {
    process.stderr.write(
      `CHANGELOG.md has no "## [${version}]" section: add one (with its Upgrade notes) before tagging v${version}.\n`,
    );
    process.exit(1);
  }
  process.stdout.write(`${section}\n`);
}
