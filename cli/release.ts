// `bun run release [-- --dry-run] [-- --skip-check]`: cuts a `v<version>` release from `main`.
// Verifies clean git state synced with `origin/main`, matching `package.json` and
// `clients/js/package.json` versions, a `## [<version>]` section in CHANGELOG.md, and passes
// `bun run check && bun run client:check` before creating and pushing the tag to trigger
// `.github/workflows/release.yml` (binaries, Worker bundle, and `@joeblew999/remy-id-client`).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { changelogSection } from "./lib/release-notes";

const ROOT = join(import.meta.dir, "..");

function say(line: string) {
  process.stdout.write(`${line}\n`);
}

function fail(message: string): never {
  process.stderr.write(`\nerr  ${message}\n`);
  process.exit(1);
}

function capture(cmd: Array<string>): { ok: boolean; out: string } {
  const res = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  return {
    ok: res.exitCode === 0,
    out: (res.stdout.toString() + res.stderr.toString()).trim(),
  };
}

function runInherit(cmd: Array<string>): void {
  const res = Bun.spawnSync(cmd, {
    cwd: ROOT,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (res.exitCode !== 0) {
    fail(`Command failed: ${cmd.join(" ")}`);
  }
}

function readVersion(relPath: string): string {
  const raw: unknown = JSON.parse(readFileSync(join(ROOT, relPath), "utf8"));
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("version" in raw) ||
    typeof raw.version !== "string"
  ) {
    fail(`${relPath} has no string "version" field.`);
  }
  return raw.version;
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    say("Usage: bun run release [-- --dry-run] [-- --skip-check]");
    say("");
    say("Verifies main is clean, versions match, CHANGELOG.md has the release section,");
    say("runs `bun run check && bun run client:check`, then tags and pushes `v<version>`.");
    return;
  }
  const dryRun = args.has("--dry-run");
  const skipCheck = args.has("--skip-check");

  const version = readVersion("package.json");
  const clientVersion = readVersion("clients/js/package.json");
  if (version !== clientVersion) {
    fail(
      `Version mismatch: package.json is ${version}, clients/js/package.json is ${clientVersion}. Keep them equal before releasing.`,
    );
  }
  const tag = `v${version}`;
  say(`=== Release ${tag}${dryRun ? " (dry run)" : ""} ===`);

  const branch = capture(["git", "rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch.ok || branch.out !== "main") {
    fail(`Releases run from main, not ${JSON.stringify(branch.out)}.`);
  }

  const dirty = capture(["git", "status", "--porcelain"]);
  if (!dirty.ok || dirty.out !== "") {
    fail("Working tree is not clean. Commit or stash changes before releasing.");
  }

  const fetch = capture(["git", "fetch", "origin", "main", "--tags"]);
  if (!fetch.ok) {
    fail(`git fetch origin failed:\n${fetch.out}`);
  }

  const head = capture(["git", "rev-parse", "HEAD"]).out;
  const remote = capture(["git", "rev-parse", "origin/main"]).out;
  if (head !== remote) {
    fail(
      `HEAD (${head.slice(0, 7)}) is not at origin/main (${remote.slice(0, 7)}). Push or pull first.`,
    );
  }

  const existing = capture(["git", "rev-parse", "-q", "--verify", `refs/tags/${tag}`]);
  if (existing.ok) {
    fail(
      `Tag ${tag} already exists. Bump version in package.json and clients/js/package.json first.`,
    );
  }

  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  if (!changelogSection(changelog, version)) {
    fail(`CHANGELOG.md has no "## [${version}]" section. Add one before releasing ${tag}.`);
  }
  say(`ok   version ${version} matches clients/js/package.json and CHANGELOG.md`);

  if (!skipCheck) {
    say("\n...  running bun run check && bun run client:check");
    runInherit(["bun", "run", "check"]);
    runInherit(["bun", "run", "client:check"]);
  }

  if (dryRun) {
    say(`\nok   dry run passed — ready to tag and push ${tag}`);
    return;
  }

  runInherit(["git", "tag", "-a", tag, "-m", `Release ${tag}`]);
  runInherit(["git", "push", "origin", tag]);
  say(`\nok   pushed ${tag} — GitHub Actions Release workflow is now building and publishing.`);
}

main();
