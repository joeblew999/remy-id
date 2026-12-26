// `bun run build:cli`: the standalone remy-id binary (cli/remy-id.ts) for every OS and CPU a release
// carries, into build/cli/, with SHA256SUMS (the `sha256sum` format mise checks downloads
// against). Each binary holds the Bun runtime and every module, with the version, the commit and
// the binary flag stamped in (server/lib/version.ts, cli/runtime.ts): no Bun, Node or checkout needed
// to run it. The asset names carry the OS and CPU (`remy-id-<os>-<cpu>`), so releases are clear to
// matches them (mise drops the suffix: the installed command is `remy-id`).
//
//   bun run build:cli                        every target
//   bun run build:cli -- --only host         this machine's only (no cross-compile download)
//   bun run build:cli -- --only linux-x64,darwin-arm64
//
// Cross-compiling fetches each target's Bun runtime once (Bun caches it). The release workflow
// (.github/workflows/release.yml) runs this on a `v*` tag.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildStamp, stampDefines } from "./build-stamp";
import { BINARY_NAME } from "../lib/runtime";

interface BuildTarget {
  /** `<os>-<cpu>` as the asset name carries it. */
  readonly id: string;
  /** Bun's --target. x64 builds take the baseline CPU, so older machines run them too. */
  readonly bun: string;
  readonly exe: string;
}

export const BUILD_TARGETS: ReadonlyArray<BuildTarget> = [
  { id: "darwin-arm64", bun: "bun-darwin-arm64", exe: "" },
  { id: "darwin-x64", bun: "bun-darwin-x64-baseline", exe: "" },
  { id: "linux-x64", bun: "bun-linux-x64-baseline", exe: "" },
  { id: "linux-arm64", bun: "bun-linux-arm64", exe: "" },
  { id: "windows-x64", bun: "bun-windows-x64-baseline", exe: ".exe" },
];

/** The release asset's file name: `remy-id-linux-x64`, `remy-id-windows-x64.exe`. */
export function assetName(target: BuildTarget): string {
  return `${BINARY_NAME}-${target.id}${target.exe}`;
}

/** This machine's `<os>-<cpu>`, as `--only host` picks it. */
export function hostId(): string {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const cpu = process.arch === "x64" ? "x64" : process.arch;
  return `${os}-${cpu}`;
}

function pick(only: string | undefined): ReadonlyArray<BuildTarget> {
  if (!only) {
    return BUILD_TARGETS;
  }
  const ids = only.split(",").map((id) => (id.trim() === "host" ? hostId() : id.trim()));
  const unknown = ids.filter((id) => !BUILD_TARGETS.some((target) => target.id === id));
  if (unknown.length > 0) {
    process.stderr.write(
      `--only takes host or ${BUILD_TARGETS.map((target) => target.id).join(", ")}, not ${unknown.join(", ")}\n`,
    );
    process.exit(2);
  }
  return BUILD_TARGETS.filter((target) => ids.includes(target.id));
}

function flag(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const root = join(import.meta.dir, "..", "..");
  const outdir = join(root, flag(args, "--outdir") ?? "build/cli");
  const targets = pick(flag(args, "--only"));
  const stamp = buildStamp(root);
  const defines = { ...stampDefines(stamp), __REMY_ID_BINARY__: "true" };
  rmSync(outdir, { recursive: true, force: true });
  mkdirSync(outdir, { recursive: true });
  process.stdout.write(
    `${BINARY_NAME} ${stamp.version} (${stamp.commit || "commit unknown"}) → ${outdir}\n`,
  );

  const sums: Array<string> = [];
  for (const target of targets) {
    const name = assetName(target);
    const outfile = join(outdir, name);
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--minify",
        "--sourcemap=none",
        `--target=${target.bun}`,
        ...Object.entries(defines).flatMap(([key, value]) => ["--define", `${key}=${value}`]),
        join(root, "cli", "remy-id.ts"),
        "--outfile",
        outfile,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    if (build.exitCode !== 0) {
      process.stderr.write(
        `${build.stdout.toString()}${build.stderr.toString()}\nBuilding ${name} failed.\n`,
      );
      process.exit(1);
    }
    const digest = createHash("sha256").update(readFileSync(outfile)).digest("hex");
    sums.push(`${digest}  ${name}`);
    const mb = (statSync(outfile).size / 1024 / 1024).toFixed(1);
    process.stdout.write(`ok   ${name} (${mb} MB)\n`);
  }
  writeFileSync(join(outdir, "SHA256SUMS"), `${sums.join("\n")}\n`);
  process.stdout.write(`ok   SHA256SUMS (${sums.length} files)\n`);
}

if (import.meta.main) {
  await main();
}
