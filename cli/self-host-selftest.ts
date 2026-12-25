// `bun run self-host:selftest` (plans/product.md, _Next, in order_, wave 1 step 5): a stranger's
// whole lifecycle with the compiled `remy-id` binary, run from an empty folder with no Bun on its
// PATH, each step checked:
//
//    1 build    the release bundle and this machine's binary (`bun run build:bundle`,
//               `bun run build:cli -- --only host`), or `--bundle <file> --binary <file>`
//    2 bundle   carries none of this instance's names or ids (the fixed protocol identifiers aside)
//    3 init     `remy-id init` writes the stranger's instance file
//    4 install  `remy-id self-host --target staging` from nothing
//    5 update   the same command again: no migration run twice, the secrets file unchanged
//    6 later    a later release with one new migration: only that one runs
//    7 floor    a release whose floor is above the installed one: refused, nothing changed
//    8 backup   `remy-id backup`: an owner-only SQL file
//    9 remove   `remy-id remove --yes`: backs up first, removes everything, nothing left
//
// Against the fake Cloudflare (cli/fake-cloudflare.ts, served by this process) by default. The walk
// then stops after the Worker's secrets, since the fake serves no Worker at its address, and the
// fake account must be empty at the end. With `--real`, against this instance's own Cloudflare
// account, as a throwaway instance: service `selfhost-check` in this instance's domain, its
// unprotected staging environment, with the Cloudflare token the runner hands over
// (`bun run self-host:selftest -- --real --target staging`). The whole walk runs there (Turnstile,
// MCP, the try-it client, smoke; no Google, Apple, Access or alert webhook). Whatever happens, it
// ends by removing what it made
// (`--keep` leaves it, to look at).
//
// Never this instance's own environments: the binary runs in a temporary folder with its own
// instance file and HOME, and only the Cloudflare token in its environment.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { deriveTarget } from "../src/lib/deploy-targets";
import { APPLE_CODE_TOKEN_TYPE } from "../src/lib/grant-types";
import { INSTANCE, parseInstance } from "../src/lib/instance";
import { parseInstanceState } from "../src/lib/instance-state";
import { REMY_ID_EVENT_TYPE_BASE } from "../src/lib/security-event-types";
import { repoRoot, say, stop } from "./_lib";
import { BUNDLE_FILE, WorkerBundleSchema, fromBase64, sha256Hex, shaFileHash } from "./bundle";
import type { WorkerBundle } from "./bundle";
import { hostId } from "./build-cli";
import { readInstanceState } from "./cloudflare-ids";
import { cloudflareApi } from "./cloudflare-api";
import type { CfApi } from "./cloudflare-api";
import { readInstalledRelease } from "./cloudflare-deploy";
import { fakeCloudflare, fakeCloudflareWorld, stateOf } from "./fake-cloudflare";
import { BINARY_NAME } from "./runtime";

const HELP = `Usage: bun run self-host:selftest -- [--real --target <name>] [--bundle <file> --binary <file>] [--keep]

A stranger's whole lifecycle with the compiled remy-id binary, from an empty folder with no Bun on
its PATH: init, self-host from nothing, self-host again, a later release, a refused skip past a
floor, backup, remove, nothing left.

  (default)          against a fake Cloudflare this script serves on 127.0.0.1
  --real             against this instance's Cloudflare account, as a throwaway instance
                     (selfhost-check); --target names the secrets store whose token it uses
  --bundle, --binary a release bundle (its .sha256 beside it) and binary already built;
                     otherwise both are built first
  --keep             leave the temporary folder (and, with --real, the throwaway) to look at`;

/** The throwaway instance's service slug (`--real`): never one of this instance's Workers. */
export const SELFTEST_SERVICE = "selfhost-check";
/** Who the throwaway's staff list names: nobody (no mail is sent to it). */
const ADMIN = "admin@example.com";
const PROBE_MIGRATION = "99991231000000_selftest_probe.sql";
const HealthSchema = z.object({ version: z.string() });

interface Options {
  readonly real: boolean;
  readonly keep: boolean;
  readonly bundle: string | null;
  readonly binary: string | null;
}

export function parseSelftestOptions(args: ReadonlyArray<string>): Options | string {
  let real = false;
  let keep = false;
  let bundle: string | null = null;
  let binary: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--real") {
      real = true;
    } else if (arg === "--keep") {
      keep = true;
    } else if (arg === "--bundle" || arg === "--binary") {
      const value = args[++i];
      if (!value || value.startsWith("--")) {
        return `${arg} takes a file`;
      }
      if (arg === "--bundle") {
        bundle = value;
      } else {
        binary = value;
      }
    } else {
      return `unknown option ${arg ?? ""}`;
    }
  }
  if ((bundle === null) !== (binary === null)) {
    return "--bundle and --binary go together (or neither: both are built)";
  }
  return { real, keep, bundle, binary };
}

/**
 * What in a bundle names this instance: its domain, workers.dev subdomain, recorded D1 and KV ids,
 * and the Cloudflare account. The protocol identifiers every install shares (the security event
 * types, the Apple token type) carry our domain by design: apps send and match them as they are.
 */
export function bundleLeaks(bundle: WorkerBundle, forbidden: ReadonlyArray<string>): Array<string> {
  const decoder = new TextDecoder();
  const parts = [
    JSON.stringify({ ...bundle, modules: [], assets: [] }),
    ...bundle.modules.map((m) => decoder.decode(fromBase64(m.content))),
    ...bundle.assets.map((a) => decoder.decode(fromBase64(a.content))),
  ];
  const text = parts
    .join("\n")
    .replaceAll(REMY_ID_EVENT_TYPE_BASE, "")
    .replaceAll(APPLE_CODE_TOKEN_TYPE, "");
  return forbidden.filter((value) => value.length >= 6 && text.includes(value));
}

/** A copy of `bundle` as a later release, with one more migration (`upgradeFrom` its floor). */
export function laterBundle(
  bundle: WorkerBundle,
  version: string,
  migration: { name: string; sql: string; upgradeFrom: string | null },
): WorkerBundle {
  return {
    ...bundle,
    version,
    upgradeFrom: migration.upgradeFrom ?? bundle.upgradeFrom,
    migrations: [...bundle.migrations, migration],
  };
}

/** The next patch release after `version` (`0.1.0` → `0.1.1`). */
export function nextPatch(version: string): string {
  const [major = "0", minor = "0", patch = "0"] = version.split(/[.+-]/);
  return `${major}.${minor}.${Number(patch) + 1}`;
}

function writeBundle(dir: string, bundle: WorkerBundle): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, BUNDLE_FILE);
  const bytes = gzipSync(JSON.stringify(bundle));
  writeFileSync(path, bytes);
  writeFileSync(`${path}.sha256`, `${sha256Hex(bytes)}  ${BUNDLE_FILE}\n`);
  return path;
}

function loadBundle(path: string): WorkerBundle {
  const bytes = readFileSync(path);
  const expected = shaFileHash(readFileSync(`${path}.sha256`, "utf8"));
  if (expected !== sha256Hex(bytes)) {
    throw new Error(`${path}: its .sha256 doesn't match`);
  }
  return WorkerBundleSchema.parse(JSON.parse(gunzipSync(bytes).toString("utf8")));
}

interface Step {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

const steps: Array<Step> = [];

function record(name: string, ok: boolean, detail: string): boolean {
  steps.push({ name, ok, detail });
  say(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
  return ok;
}

/** Runs `bun run <script> [args]` in the checkout, attached to this terminal. */
function runScript(root: string, script: string, args: ReadonlyArray<string> = []): boolean {
  const result = Bun.spawnSync(["bun", "run", script, ...(args.length ? ["--", ...args] : [])], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
  });
  return result.exitCode === 0;
}

/** Streams a child's output to this terminal while keeping a copy. */
async function tee(stream: ReadableStream<Uint8Array>, into: Array<string>): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    into.push(text);
    process.stdout.write(text);
  }
}

function newest(dir: string): string | null {
  if (!existsSync(dir)) {
    return null;
  }
  const files = readdirSync(dir)
    .map((name) => join(dir, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return files[0] ?? null;
}

function fileHash(path: string): string | null {
  return existsSync(path) ? sha256Hex(readFileSync(path)) : null;
}

async function main(args: ReadonlyArray<string>): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const options = parseSelftestOptions(args);
  if (typeof options === "string") {
    stop(`${options}. See bun run self-host:selftest -- --help.`);
  }
  if (process.platform === "win32") {
    stop("The self-host selftest runs on macOS and Linux (it empties PATH to /usr/bin:/bin).");
  }
  const root = repoRoot;
  const realToken = process.env.CLOUDFLARE_API_TOKEN?.trim() ?? "";
  const realAccount = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
  if (options.real && (!realToken || !realAccount)) {
    stop(
      "--real needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID from the secrets store: run it as bun run self-host:selftest -- --real --target <name>.",
    );
  }

  say(
    `\n=== Self-host selftest: ${options.real ? `a throwaway instance (${SELFTEST_SERVICE}) on this instance's Cloudflare account` : "a fake Cloudflare on 127.0.0.1"} ===`,
  );

  // 1. The release bundle and the binary.
  let bundlePath = options.bundle && resolve(options.bundle);
  let binaryPath = options.binary && resolve(options.binary);
  if (!bundlePath || !binaryPath) {
    say("\n...  building the release bundle and this machine's binary");
    if (!runScript(root, "build:bundle") || !runScript(root, "build:cli", ["--only", "host"])) {
      record("build", false, "the bundle or the binary didn't build: see above");
      return 1;
    }
    bundlePath = join(root, "build", "bundle", BUNDLE_FILE);
    binaryPath = join(root, "build", "cli", `${BINARY_NAME}-${hostId()}`);
    record("build", true, `${bundlePath} and ${binaryPath}`);
  }
  const bundle = loadBundle(bundlePath);

  // 2. Nothing of this instance in the bundle.
  const state = readInstanceState();
  const forbidden = [
    INSTANCE.domain,
    ...(INSTANCE.workersDevSubdomain ? [`${INSTANCE.workersDevSubdomain}.workers.dev`] : []),
    ...Object.values(state.cloudflareIds).flatMap((ids) => [ids.database ?? "", ids.kv ?? ""]),
    realAccount,
  ].filter(Boolean);
  const leaks = bundleLeaks(bundle, forbidden);
  record(
    "bundle",
    leaks.length === 0,
    leaks.length === 0
      ? `release ${bundle.version}: ${bundle.modules.length} modules, ${bundle.assets.length} assets, ${bundle.migrations.length} migrations, none of this instance's names or ids`
      : `it carries ${leaks.length} of this instance's names or ids`,
  );

  // A fake Cloudflare in this process, or the real one.
  const world = options.real ? null : fakeCloudflareWorld();
  const server = world
    ? Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fakeCloudflare(world) })
    : null;
  const apiBase = server ? `http://127.0.0.1:${server.port}/client/v4` : null;
  const api: CfApi | null = world
    ? cloudflareApi({
        CLOUDFLARE_API_TOKEN: world.token,
        CLOUDFLARE_ACCOUNT_ID: world.account,
        REMY_ID_CLOUDFLARE_API: apiBase ?? undefined,
      })
    : cloudflareApi({ CLOUDFLARE_API_TOKEN: realToken, CLOUDFLARE_ACCOUNT_ID: realAccount });

  // The stranger's empty folder: its own HOME, PATH without Bun, only Cloudflare's token.
  const work = mkdtempSync(join(tmpdir(), "remy-id-selfhost-"));
  const home = join(work, "home");
  mkdirSync(home);
  const binary = join(work, BINARY_NAME);
  copyFileSync(binaryPath, binary);
  chmodSync(binary, 0o755);
  const env: Record<string, string> = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    CLOUDFLARE_API_TOKEN: world ? world.token : realToken,
    CLOUDFLARE_ACCOUNT_ID: world ? world.account : realAccount,
    ...(apiBase ? { REMY_ID_CLOUDFLARE_API: apiBase } : null),
  };
  const noBun = !["/usr/bin/bun", "/bin/bun"].some((path) => existsSync(path));
  record(
    "no Bun",
    noBun,
    noBun ? "PATH is /usr/bin:/bin, with no bun on it" : "bun is on /usr/bin:/bin",
  );

  async function remyId(
    commandArgs: ReadonlyArray<string>,
  ): Promise<{ code: number; out: string }> {
    say(`\n$ remy-id ${commandArgs.join(" ")}`);
    const child = Bun.spawn([binary, ...commandArgs], {
      cwd: work,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const out: Array<string> = [];
    await Promise.all([tee(child.stdout, out), tee(child.stderr, out)]);
    return { code: await child.exited, out: out.join("") };
  }

  let installed = false;
  let environment = "";
  const check = record;

  const lifecycle = async (): Promise<void> => {
    // 3. init.
    const domain = options.real ? INSTANCE.domain : "example.com";
    const init = await remyId([
      "init",
      "--domain",
      domain,
      ...(options.real ? ["--service", SELFTEST_SERVICE] : []),
      ...(options.real && INSTANCE.zone !== INSTANCE.domain ? ["--zone", INSTANCE.zone] : []),
    ]);
    const instanceFile = join(work, "remy-id.instance.json");
    if (!check("init", init.code === 0 && existsSync(instanceFile), `exit ${init.code}`)) {
      return;
    }
    const theirs = parseInstance(JSON.parse(readFileSync(instanceFile, "utf8")), instanceFile);
    // The environment it installs: the first unprotected one `init` wrote, so remove takes it all.
    const unprotected = theirs.environments.find((e) => !e.protected);
    if (!unprotected) {
      check("init", false, "the instance file has no unprotected environment to install");
      return;
    }
    environment = unprotected.name;
    const target = deriveTarget(environment, theirs);
    const ours = INSTANCE.environments.map((e) => deriveTarget(e.name).worker);
    if (
      !check(
        "names",
        // On this instance's own account, its Worker names must differ from ours.
        (!options.real || !ours.includes(target.worker)) && target.rateLimitNamespaceOffset !== 0,
        `Worker ${target.worker} at ${target.host}, rate limits from ${target.rateLimitNamespaceOffset + 1001}; this instance's Workers are ${ours.join(", ")}`,
      )
    ) {
      return;
    }
    const secretsFile = join(work, ".remy-id", `${environment}.env`);
    const stateFile = join(work, "instance-state", `${theirs.service}.${theirs.domain}.json`);
    const databaseId = (): string | null =>
      existsSync(stateFile)
        ? (parseInstanceState(readFileSync(stateFile, "utf8"), stateFile).cloudflareIds[environment]
            ?.database ?? null)
        : null;
    const installedRelease = async () => {
      const id = databaseId();
      return api && id ? ((await readInstalledRelease(api, id))?.version ?? null) : null;
    };
    const walk = (bundleFile: string) => [
      "self-host",
      "--bundle",
      bundleFile,
      "--target",
      environment,
      "--admin",
      ADMIN,
      "--onboard-email",
      "--without",
      "google,apple,access,alerts",
      ...(options.real ? [] : ["--until", "worker-secrets"]),
    ];

    // 4. From nothing.
    const first = await remyId(walk(bundlePath));
    installed = true;
    const mode = existsSync(secretsFile) ? statSync(secretsFile).mode & 0o777 : null;
    if (
      !check(
        "install",
        first.code === 0 && mode === 0o600 && (await installedRelease()) === bundle.version,
        `exit ${first.code}, secrets file ${mode === null ? "missing" : mode.toString(8)}, release ${bundle.version} recorded`,
      )
    ) {
      return;
    }
    if (options.real) {
      const health = HealthSchema.safeParse(
        await fetch(`https://${target.host}/health`)
          .then((res) => res.json())
          .catch(() => null),
      ).data;
      check(
        "live",
        health?.version === bundle.version,
        `https://${target.host}/health answers release ${health?.version ?? "nothing"}`,
      );
    }

    // 5. The same command again: an update with nothing to do.
    const before = fileHash(secretsFile);
    const again = await remyId(walk(bundlePath));
    check(
      "update",
      again.code === 0 &&
        /no migrations to run/.test(again.out) &&
        /its secrets kept/.test(again.out) &&
        fileHash(secretsFile) === before,
      `exit ${again.code}; no migration run twice, the Worker's secrets kept, the secrets file unchanged`,
    );

    // 6. A later release with one new migration.
    const later = nextPatch(bundle.version);
    const laterRelease = laterBundle(bundle, later, {
      name: PROBE_MIGRATION,
      sql: "CREATE TABLE IF NOT EXISTS `selftest_probe` (`id` integer PRIMARY KEY NOT NULL);",
      upgradeFrom: null,
    });
    const laterPath = writeBundle(join(work, "releases", later), laterRelease);
    const upgrade = await remyId(walk(laterPath));
    check(
      "later release",
      upgrade.code === 0 &&
        /1 migration\(s\) to run/.test(upgrade.out) &&
        upgrade.out.includes(PROBE_MIGRATION) &&
        (await installedRelease()) === later,
      `exit ${upgrade.code}; release ${later} ran its one new migration and was recorded`,
    );

    // 7. A release that can't upgrade this one directly.
    const [major = "0"] = bundle.version.split(".");
    const floor = `${Number(major) + 8}.0.0`;
    const far = `${Number(major) + 9}.0.0`;
    const farPath = writeBundle(
      join(work, "releases", far),
      laterBundle(laterRelease, far, {
        name: "99991231000001_selftest_floor.sql",
        sql: `-- remy-id:upgrade-from ${floor}\nCREATE TABLE IF NOT EXISTS \`selftest_floor\` (\`id\` integer PRIMARY KEY NOT NULL);`,
        upgradeFrom: floor,
      }),
    );
    const refused = await remyId(walk(farPath));
    const stillLater = (await installedRelease()) === later;
    check(
      "floor",
      refused.code !== 0 && refused.out.includes(`Install ${floor} first`) && stillLater,
      `release ${far} refused to skip past ${floor}; ${stillLater ? `still ${later}` : "the installed release changed"}`,
    );

    // 8. Backup.
    const backup = await remyId(["backup", "--target", environment]);
    const file = newest(join(work, ".remy-id", "backups"));
    const sql = file ? readFileSync(file, "utf8") : "";
    const backupMode = file ? statSync(file).mode & 0o777 : null;
    check(
      "backup",
      backup.code === 0 &&
        backupMode === 0o600 &&
        sql.includes("CREATE TABLE") &&
        sql.includes("selftest_probe"),
      `exit ${backup.code}, ${file ? `${Math.round(sql.length / 1024)} KiB, mode ${backupMode?.toString(8)}` : "no file"}`,
    );
  };

  try {
    await lifecycle();
  } finally {
    // 9. Remove: always, once something was made (unless --keep).
    if (installed && !options.keep) {
      const removed = await remyId(["remove", "--target", environment, "--yes"]);
      const backedUp = /backed up to/.test(removed.out);
      let empty = true;
      let left = "";
      if (world) {
        const after = stateOf(world);
        const remaining = {
          workers: Object.keys(after.workers),
          d1: after.d1.map((d) => d.name),
          kv: after.kv.map((k) => k.title),
          queues: after.queues.map((q) => q.name),
          domains: after.domains,
          emailSending: after.emailSending,
        };
        empty = Object.values(remaining).every((list) => list.length === 0);
        left = empty ? "" : `; the fake still holds ${JSON.stringify(remaining)}`;
      }
      check(
        "remove",
        removed.code === 0 && backedUp && !/^FAIL/m.test(removed.out) && empty,
        `exit ${removed.code}, backed up first: ${backedUp ? "yes" : "no"}${left}`,
      );
    }
    void server?.stop(true);
    if (options.keep) {
      say(
        `\n--   kept ${work}${options.real && installed ? ` and the throwaway; remove it with: cd ${work} && ./${BINARY_NAME} remove --target ${environment}` : ""}`,
      );
    } else {
      rmSync(work, { recursive: true, force: true });
    }
  }

  say("\n=== Self-host selftest ===");
  for (const step of steps) {
    say(`${step.ok ? "ok  " : "FAIL"} ${step.name}`);
  }
  const ok = steps.length > 0 && steps.every((step) => step.ok);
  say(ok ? "\nok   a stranger's whole lifecycle passed" : "\nFAIL see above");
  return ok ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
