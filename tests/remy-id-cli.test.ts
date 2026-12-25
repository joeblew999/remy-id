// The remy-id command (cli/remy-id.ts, plans/product.md stage 4): one command for the operator
// scripts, runnable from the checkout and as a standalone binary. These pin its rules:
//   - its commands are package.json's operator scripts, through the same target runner;
//   - help and the version never reach a vault, and a bare `setup` never starts the walk: the walk
//     needs a named target (or a person typing its name), and a run with no terminal is refused;
//   - every question an unattended run meets stops it at once, naming the flag that answers it;
//   - the CLI runs its own scripts with scriptCommand (never `bun` from PATH), and messages say
//     `remy-id …` in the binary (binaryCommand) and `bun run …` in the checkout.
// The spawned runs use Bun from the checkout, with stdin not a terminal, and never reach the runner.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp } from "void/testing";
import type { TestApp } from "void/testing";
import { z } from "zod";
import { BUILD_TARGETS, assetName } from "../cli/build-cli";
import { changelogSection } from "../cli/release-notes";
import { COMMANDS, COMMAND_NAMES, commandHelp, isWalk, walkGate } from "../cli/remy-id-commands";
import { CLI_SCRIPTS, binaryCommand, unattendedProblem } from "../cli/runtime";
import { parseSelftestArgs, walkArgsOf } from "../cli/setup-selftest-plan";
import { OPTIONAL_STEPS, parseWalkChoices } from "../cli/setup-walk-plan";
import { TARGET_NAMED_ENV, asksForHelp, runnerEnv } from "../cli/target-args";
import { DEFAULT_TARGET } from "../src/lib/deploy-targets";
import { REMY_ID_VERSION } from "../src/lib/version";

const ROOT = join(import.meta.dirname, "..");

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

const PackageSchema = z.object({ version: z.string(), scripts: z.record(z.string(), z.string()) });
const pkg = PackageSchema.parse(JSON.parse(read("package.json")));

/** `bun cli/remy-id.ts <args>` from the checkout, with no terminal and no target in the shell. */
function remyId(args: ReadonlyArray<string>, file = "cli/remy-id.ts") {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of ["REMY_ID_TARGET", TARGET_NAMED_ENV, "REMY_ID_URL", "FNOX_PROFILE"]) {
    delete env[name];
  }
  const done = spawnSync("bun", [file, ...args], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 20_000,
  });
  return { code: done.status, out: done.stdout, err: done.stderr };
}

describe("the commands", () => {
  it("are package.json's operator scripts, through the same target runner", () => {
    for (const name of COMMAND_NAMES) {
      const spec = COMMANDS[name];
      const runner = spec.vault ? "bun cli/target.ts" : "bun cli/target.ts --no-vault";
      const command = [runner, "bun", `cli/${spec.script}.ts`, ...spec.prefix].join(" ");
      expect(pkg.scripts[name], name).toBe(command);
    }
  });

  it("each run a script the binary carries", () => {
    const dispatcher = read("cli/remy-id.ts");
    for (const script of CLI_SCRIPTS) {
      expect(readdirSync(join(ROOT, "cli")), script).toContain(`${script}.ts`);
      expect(dispatcher, script).toContain(`import("./${script}")`);
    }
  });

  it("have help in the checkout's words, which the binary reads as remy-id …", () => {
    for (const name of COMMAND_NAMES.filter((n) => n !== "admin")) {
      const help = COMMANDS[name].help.join("\n");
      expect(help, name).toMatch(new RegExp(`^Usage: bun run ${name}\\b`));
      expect(help, name).toContain("--target <name>");
      expect(help, name).toContain("--help");
      const binary = binaryCommand(help);
      expect(binary, name).toMatch(new RegExp(`^Usage: remy-id ${name}\\b`));
      // Only checkout-only commands stay `bun run …` (the gate inside a deploy).
      expect(binary.match(/bun run [\w:]+/g) ?? [], name).toEqual(
        name === "deploy" ? ["bun run check"] : [],
      );
    }
    expect(commandHelp("setup")).toContain("--with <steps>");
  });
});

describe("binaryCommand", () => {
  it("writes `bun run` commands the way the binary takes them", () => {
    expect(binaryCommand("bun run setup google -- --wizard --target trial")).toBe(
      "remy-id setup google --wizard --target trial",
    );
    expect(binaryCommand("bun run doctor -- --target trial")).toBe("remy-id doctor --target trial");
    expect(
      binaryCommand("Then run it again: bun run setup -- --target trial (done steps are skipped)."),
    ).toBe("Then run it again: remy-id setup --target trial (done steps are skipped).");
    expect(binaryCommand("Run `bun run admin login --no-browser` first")).toBe(
      "Run `remy-id admin login --no-browser` first",
    );
    expect(binaryCommand("bun run mcp:connect -- --apply --target trial")).toBe(
      "remy-id mcp connect --apply --target trial",
    );
    expect(binaryCommand("bun run setup:selftest -- --from-nothing")).toBe(
      "remy-id setup selftest --from-nothing",
    );
    expect(binaryCommand("bun run setup:google:open -- --target trial")).toBe(
      "remy-id setup google --open --target trial",
    );
    expect(binaryCommand("bun run email:setup")).toBe("remy-id setup email");
    // Two commands in one sentence: each is its own.
    expect(binaryCommand("bun run doctor, then bun run setup mcp -- --grant x")).toBe(
      "remy-id doctor, then remy-id setup mcp --grant x",
    );
  });

  it("leaves checkout-only scripts as they are", () => {
    for (const text of [
      "bun run check",
      "bun run secrets:move -- --check",
      "bun run email:status",
    ]) {
      expect(binaryCommand(text)).toBe(text);
    }
  });
});

describe("the walk's gate", () => {
  it("walks a named target, prints help when bare, asks in a terminal, refuses without one", () => {
    expect(walkGate([], true, false, "trial")).toEqual({ kind: "walk" });
    expect(walkGate(["--admin", "a@b.co"], true, false, "live")).toEqual({ kind: "walk" });
    expect(walkGate([], false, true, "live")).toEqual({ kind: "help" });
    expect(walkGate([], false, false, "live")).toEqual({ kind: "help" });
    expect(walkGate(["--with", "none"], false, true, "live")).toEqual({ kind: "ask" });
    const refused = walkGate(["--with", "none"], false, false, "live");
    expect(refused.kind).toBe("refuse");
    expect("message" in refused ? refused.message : "").toContain("bun run setup -- --target live");
  });

  it("is only the walk: an item or remove-all is not", () => {
    expect(isWalk([])).toBe(true);
    expect(isWalk(["--admin", "a@b.co"])).toBe(true);
    expect(isWalk(["google"])).toBe(false);
    expect(isWalk(["--remove-all", "--yes"])).toBe(false);
  });

  it("knows the target was named from the runner, never from the shell", () => {
    const shell = { PATH: "/bin", [TARGET_NAMED_ENV]: "1" };
    expect(runnerEnv(shell, DEFAULT_TARGET, true)).toEqual({ PATH: "/bin" });
    expect(runnerEnv(shell, DEFAULT_TARGET, true, [], true)).toEqual({
      PATH: "/bin",
      [TARGET_NAMED_ENV]: "1",
    });
  });
});

describe("unattended runs", () => {
  it("answer the walk's optional steps with --with and --without", () => {
    expect(parseWalkChoices(undefined, undefined)).toEqual({});
    expect(parseWalkChoices("google", undefined)).toEqual({
      google: true,
      apple: false,
      access: false,
      alerts: false,
    });
    expect(parseWalkChoices("all", undefined)).toEqual({
      google: true,
      apple: true,
      access: true,
      alerts: true,
    });
    expect(parseWalkChoices("none", undefined)).toEqual({
      google: false,
      apple: false,
      access: false,
      alerts: false,
    });
    expect(parseWalkChoices(undefined, "apple")).toEqual({ apple: false });
    expect(parseWalkChoices("google", "apple,access")).toEqual({
      google: true,
      apple: false,
      access: false,
      alerts: false,
    });
    expect(parseWalkChoices("gogle", undefined)).toHaveProperty("error");
    expect(parseWalkChoices("google", "google")).toHaveProperty("error");
    expect(OPTIONAL_STEPS).toEqual(["google", "apple", "access", "alerts"]);
  });

  it("hand the walk's flags through --from-nothing, in any order", () => {
    const argv = ["--with", "google", "--from-nothing", "--without", "apple", "--yes"];
    expect(parseSelftestArgs(argv)).toMatchObject({ fromNothing: true, yes: true });
    expect(walkArgsOf([...argv, "--delete-empty-worker", "--admin", "a@b.co"])).toEqual([
      "--with",
      "google",
      "--without",
      "apple",
      "--delete-empty-worker",
      "--admin",
      "a@b.co",
    ]);
    expect(parseSelftestArgs(["--without", "apple"])).toHaveProperty("error");
  });

  it("name the flag that answers a question up front", () => {
    expect(unattendedProblem("     Email: ", "--email <you@example.com>")).toBe(
      'No terminal to answer "Email". Answer it up front with --email <you@example.com>, or run this in a terminal.',
    );
    expect(unattendedProblem("Press Enter... ")).toContain("a person must answer it");
  });

  it("stop at once on a question no flag answered", () => {
    const login = remyId(["internal", "admin", "login"]);
    expect(login.code).toBe(1);
    expect(login.out).toContain("No terminal to answer");
    expect(login.out).toContain("--no-browser");
  });
});

describe("remy-id from the checkout (never reaching a vault)", () => {
  it("prints help when run bare, and the version", () => {
    const bare = remyId([]);
    expect(bare.code).toBe(0);
    for (const name of COMMAND_NAMES) {
      expect(bare.out).toContain(`  ${name}`);
    }
    const version = remyId(["--version"]);
    expect(version.code).toBe(0);
    expect(version.out.startsWith(`remy-id ${pkg.version} `)).toBe(true);
  });

  it("prints a command's help without the runner", () => {
    const help = remyId(["setup", "--help", "--target", DEFAULT_TARGET.name]);
    expect(help.code).toBe(0);
    expect(help.out).toMatch(/^Usage: bun run setup/);
    expect(help.err).not.toContain("==>");
    expect(remyId(["logs", "-h"]).out).toMatch(/^Usage: bun run logs/);
    expect(remyId(["doctor", "--version"]).out).toMatch(/^remy-id /);
  });

  it("never starts the walk on a bare setup", () => {
    const bare = remyId(["setup"]);
    expect(bare.code).toBe(0);
    expect(bare.out).toMatch(/^Usage: bun run setup/);
    // Walk flags but no target, and no terminal to ask in: refused before anything runs.
    const unnamed = remyId(["setup", "--admin", "a@b.co"]);
    expect(unnamed.code).toBe(2);
    expect(unnamed.err).toContain("starts only on a target you name");
    // The Setup CLI itself holds the same line (bun run setup goes straight to it).
    const direct = remyId(["--with", "none"], "cli/setup.ts");
    expect(direct.code).toBe(1);
    expect(direct.out).toContain("starts only on a target you name");
  });

  it("refuses an unknown command", () => {
    const unknown = remyId(["frob"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("Unknown command: frob");
  });
});

describe("the CLI runs its own scripts, never `bun` from PATH", () => {
  /** Spawns of bun or bunx left in cli/: each runs Void from a checkout (requireCheckout). */
  const CHECKOUT_SPAWNS = [
    'cli/_lib.ts → ["bunx", "void"', // voidRun: void secret, void email status, void db execute
    'cli/deploy.ts → ["bun", "run", "check"]', // the gate, inside a deploy
    'cli/deploy.ts → ["bunx", "void", "deploy"', // the deploy itself
    'cli/email-setup.ts → ["bunx", "void", "email"', // void email setup
    'cli/register-client.ts → ["bunx", "void", "secret"', // in another app's checkout
    'cli/self-host-selftest.ts → ["bun", "run"', // builds the bundle and binary it then proves
  ];

  it("spawns bun or bunx only where Void runs from a checkout", () => {
    const found = new Set<string>();
    for (const file of readdirSync(join(ROOT, "cli")).filter((f) => f.endsWith(".ts"))) {
      for (const match of read(`cli/${file}`).matchAll(/\["bunx?"(?:, "[\w-]+"){1,2}\]?/g)) {
        found.add(`cli/${file} → ${match[0]}`);
      }
    }
    expect([...found].sort()).toEqual([...CHECKOUT_SPAWNS].sort());
  });
});

describe("releases", () => {
  it("name each binary by OS and CPU, as mise's github backend matches them", () => {
    expect(BUILD_TARGETS.map(assetName)).toEqual([
      "remy-id-darwin-arm64",
      "remy-id-darwin-x64",
      "remy-id-linux-x64",
      "remy-id-linux-arm64",
      "remy-id-windows-x64.exe",
    ]);
  });

  it("take their notes from the version's changelog section", () => {
    const changelog = [
      "# Changelog",
      "## [Unreleased]",
      "- next",
      "## [0.2.0] - 2027-01-02",
      "### Added",
      "- a thing",
      "### Upgrade notes",
      "- none",
      "## [0.1.0] - 2026-12-24",
      "- first",
    ].join("\n");
    expect(changelogSection(changelog, "0.2.0")).toBe(
      "### Added\n- a thing\n### Upgrade notes\n- none",
    );
    expect(changelogSection(changelog, "0.1.0")).toBe("- first");
    expect(changelogSection(changelog, "0.3.0")).toBeNull();
  });

  it("run on a tag in CI, after the gate, and never tag or deploy themselves", () => {
    const release = read(".github/workflows/release.yml");
    expect(release).toContain('tags: ["v*.*.*"]');
    expect(release).toContain("bun run check");
    expect(release).toContain("bun run build:cli");
    expect(release).toContain("bun cli/release-notes.ts");
    expect(release).not.toMatch(/git tag|git push|bun run deploy|void deploy/);
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toContain("bun run check");
    expect(ci).toContain("MISE_ENABLE_TOOLS: bun,node");
  });
});

describe("the version", () => {
  it("is package.json's, stamped into the build (src/lib/version.ts)", () => {
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/);
    expect(REMY_ID_VERSION).toBe(pkg.version);
  });

  it("has a changelog entry with upgrade notes", () => {
    const changelog = read("CHANGELOG.md");
    expect(changelog).toContain("## [Unreleased]");
    expect(changelog).toContain("### Upgrade notes");
  });

  describe("on the Worker", () => {
    let app: TestApp | null = null;
    beforeAll(async () => {
      app = await createTestApp();
    });
    afterAll(async () => {
      await app?.dispose();
    });

    it("is what /health reports, with the commit", async () => {
      const res = await app?.fetch("https://remy-id.test/health");
      const body = z
        .object({ ok: z.boolean(), version: z.string(), commit: z.string().nullable() })
        .parse(await res?.json());
      expect(body).toMatchObject({ ok: true, version: pkg.version });
      expect(body.commit === null || /^[0-9a-f]{7,12}$/.test(body.commit)).toBe(true);
    });
  });

  it("is asked for by --help and --version alone, never with the vault", () => {
    expect(asksForHelp(["setup", "--help"])).toBe(true);
    expect(asksForHelp(["-h"])).toBe(true);
    expect(asksForHelp(["admin", "--", "--help"])).toBe(false);
    expect(asksForHelp(["setup"])).toBe(false);
  });
});
