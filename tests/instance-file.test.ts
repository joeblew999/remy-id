// The binary runs as the operator's own instance (cli/instance-file.ts, cli/instance-init.ts;
// plans/product.md stages 3 and 4), on any platform. These pin:
//   - where the instance file comes from: --instance, REMY_ID_INSTANCE, the current folder or one
//     above it, then a checkout's own; from a checkout's source always that checkout's file;
//   - that a stranger with none is told exactly how to make one, and `remy-id init` makes a valid
//     one from flags (and refuses to guess with no terminal);
//   - the Cloudflare account found from the token when CLOUDFLARE_ACCOUNT_ID isn't set;
//   - the openers, clipboard and process killing per platform.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { pickAccount, tokenAccounts } from "../cli/cloudflare/cloudflare-api";
import {
  INSTANCE_ENV,
  findInstanceFile,
  loadInstanceFile,
  missingInstanceMessage,
  takeInstanceFlag,
} from "../cli/lib/instance-file";
import { starterInstance } from "../cli/lib/instance-init";
import { takeAccountFlag } from "../cli/lib/target-args";
import { clipboardCommand, openerCommand, treeKillPlan } from "../cli/lib/terminal";
import { INSTANCE_FILE, parseInstance } from "../server/lib/setup/instance";
import { deriveTarget } from "../server/lib/setup/deploy-targets";

const ROOT = join(import.meta.dirname, "..");
const ACCOUNT = "0123456789abcdef0123456789abcdef";

/** A fake fetch answering every request with this status and JSON body. */
function answer(status: number, body: unknown) {
  return () => Promise.resolve(new Response(JSON.stringify(body), { status }));
}
/** A machine with xdg-open and pgrep installed, and one with neither. */
const has = (tool: string) => tool === "xdg-open" || tool === "pgrep";
const none = () => false;

const dirs: Array<string> = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "remy-id-instance-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("finding the instance file", () => {
  const files = new Set(["/ops/acme/remy-id.instance.json", "/checkout/remy-id.instance.json"]);
  const exists = (path: string) => files.has(path);
  const binary = { compiled: true, env: {}, flag: null, checkout: null } as const;

  it("takes --instance out of the arguments, before `--` only", () => {
    expect(takeInstanceFlag(["doctor", "--instance", "a.json", "--target", "x"])).toEqual({
      path: "a.json",
      rest: ["doctor", "--target", "x"],
    });
    expect(takeInstanceFlag(["--instance=a.json", "--", "--instance", "b"])).toEqual({
      path: "a.json",
      rest: ["--", "--instance", "b"],
    });
    expect(takeInstanceFlag(["--instance"])).toHaveProperty("error");
    expect(takeInstanceFlag(["--instance", "a", "--instance", "b"])).toHaveProperty("error");
  });

  it("in the binary: the named file, else the current folder or one above it, else a checkout's", () => {
    expect(findInstanceFile({ ...binary, cwd: "/ops/acme/deploy/logs" }, exists)).toEqual({
      kind: "file",
      path: "/ops/acme/remy-id.instance.json",
      from: "search",
    });
    expect(
      findInstanceFile(
        { ...binary, cwd: "/elsewhere", flag: "/ops/acme/remy-id.instance.json" },
        exists,
      ),
    ).toEqual({ kind: "file", path: "/ops/acme/remy-id.instance.json", from: "flag" });
    expect(
      findInstanceFile(
        { ...binary, cwd: "/ops/acme", env: { [INSTANCE_ENV]: "remy-id.instance.json" } },
        exists,
      ),
    ).toEqual({ kind: "file", path: "/ops/acme/remy-id.instance.json", from: "env" });
    expect(
      findInstanceFile({ ...binary, cwd: "/elsewhere", checkout: "/checkout" }, exists),
    ).toEqual({
      kind: "file",
      path: "/checkout/remy-id.instance.json",
      from: "checkout",
    });
    // A named file that isn't there is an error, never a silent fallback.
    const named = findInstanceFile({ ...binary, cwd: "/ops/acme", flag: "nope.json" }, exists);
    expect(named.kind).toBe("error");
  });

  it("tells a stranger with none exactly how to make one", () => {
    const found = findInstanceFile({ ...binary, cwd: "/tmp/empty" }, exists);
    expect(found).toEqual({ kind: "missing", message: missingInstanceMessage("/tmp/empty") });
    expect(missingInstanceMessage("/tmp/empty")).toContain("remy-id init --domain example.com");
    expect(missingInstanceMessage("/tmp/empty")).toContain("--instance <path>");
  });

  it("from a checkout's source: always the checkout's own file (void.config.ts reads it too)", () => {
    const source = { compiled: false, env: {}, flag: null, checkout: "/checkout" } as const;
    expect(findInstanceFile({ ...source, cwd: "/ops/acme" }, exists)).toEqual({ kind: "checkout" });
    expect(
      findInstanceFile({ ...source, cwd: "/checkout", flag: "remy-id.instance.json" }, exists),
    ).toEqual({ kind: "checkout" });
    expect(
      findInstanceFile(
        { ...source, cwd: "/ops/acme", flag: "/ops/acme/remy-id.instance.json" },
        exists,
      ).kind,
    ).toBe("error");
  });

  it("checks the file with the same schema, naming the field that is wrong", () => {
    expect(loadInstanceFile("x.json", () => "{")).toHaveProperty("error");
    const wrong = loadInstanceFile("x.json", () => JSON.stringify({ service: "Remy ID" }));
    expect("error" in wrong ? wrong.error : "").toMatch(/x\.json/);
    const ours = loadInstanceFile(join(ROOT, INSTANCE_FILE));
    expect("instance" in ours ? ours.instance.secretsStore : null).toBe("sigillo");
  });
});

describe("remy-id init", () => {
  it("writes a valid starter: the env store, the first environment protected", () => {
    const { json, instance } = starterInstance({ domain: "Example.com" });
    expect(JSON.parse(json)).toEqual({
      service: "remy-id",
      domain: "example.com",
      environments: [
        { name: "production", protected: true },
        { name: "staging", protected: false },
      ],
      secrets: { store: "env" },
    });
    expect(parseInstance(JSON.parse(json))).toEqual(instance);
    expect(instance.secretsStore).toBe("env");
    const staging = deriveTarget("staging", instance);
    expect(staging.worker).toBe("remy-id-staging");
    expect(staging.host).toBe("remy-id-staging.example.com");
  });

  it("takes every field as a flag, and refuses a mistake before writing", () => {
    const { instance } = starterInstance({
      domain: "id.acme.test",
      zone: "acme.test",
      service: "acme-id",
      environments: "live, trial",
      protected: "none",
      store: "fnox",
    });
    expect(instance.environments.map((e) => [e.name, e.protected])).toEqual([
      ["live", false],
      ["trial", false],
    ]);
    expect(instance.zone).toBe("acme.test");
    expect(instance.secretsStore).toBe("fnox");
    expect(() => starterInstance({ domain: "example.com", store: "bitwarden" })).toThrow(
      "--store takes env, fnox, sigillo",
    );
    expect(() => starterInstance({ domain: "example.com", protected: "prod" })).toThrow(
      "--protected names prod",
    );
    expect(() => starterInstance({ domain: "example.com", store: "sigillo" })).toThrow(
      /secretsOrigin/,
    );
  });

  it("with no terminal: needs --domain, names it, and writes nothing", () => {
    const dir = tempDir();
    const run = (args: Array<string>) =>
      spawnSync("bun", [join(ROOT, "cli/remy-id.ts"), "init", ...args], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 20_000,
      });
    const refused = run([]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("--domain <domain>");
    expect(() => readFileSync(join(dir, INSTANCE_FILE))).toThrow();

    const made = run(["--domain", "example.com", "--environments", "prod,trial"]);
    expect(made.status, made.stderr).toBe(0);
    expect(made.stdout).toContain("--target trial");
    const written = parseInstance(JSON.parse(readFileSync(join(dir, INSTANCE_FILE), "utf8")));
    expect(written.environments.map((e) => e.name)).toEqual(["prod", "trial"]);
    // Never over a file that is there.
    expect(run(["--domain", "example.com"]).status).toBe(1);
  });
});

describe("the Cloudflare account, when CLOUDFLARE_ACCOUNT_ID isn't set", () => {
  it("is the token's only account, or the one --account names", async () => {
    const one = await tokenAccounts(
      "token",
      answer(200, { success: true, result: [{ id: ACCOUNT, name: "Acme" }] }),
    );
    expect(one).toEqual({ accounts: [{ id: ACCOUNT, name: "Acme" }] });
    const accounts = "accounts" in one ? one.accounts : [];
    expect(pickAccount(accounts, null)).toEqual({ account: { id: ACCOUNT, name: "Acme" } });
    const two = [...accounts, { id: "f".repeat(32), name: "Other" }];
    expect(pickAccount(two, null)).toEqual({ choose: two });
    expect(pickAccount(two, "f".repeat(32))).toEqual({ account: two[1] });
    expect(pickAccount(two, "e".repeat(32))).toHaveProperty("error");
    expect(pickAccount([], null)).toHaveProperty("error");
  });

  it("says plainly when Cloudflare refuses the token, without the token", async () => {
    const refused = await tokenAccounts(
      "fake-token-value",
      answer(400, { success: false, errors: [{ code: 6003, message: "Invalid request headers" }] }),
    );
    expect(refused).toEqual({
      error: "Cloudflare refused CLOUDFLARE_API_TOKEN (HTTP 400: Invalid request headers)",
    });
    const down = await tokenAccounts("t", () => Promise.reject(new Error("offline")));
    expect("error" in down ? down.error : "").toContain("not answering");
  });

  it("--account takes an account id, before `--` only", () => {
    expect(takeAccountFlag(["doctor", "--account", ACCOUNT])).toEqual({
      account: ACCOUNT,
      rest: ["doctor"],
    });
    expect(takeAccountFlag(["--", "--account", "x"])).toEqual({
      account: null,
      rest: ["--", "--account", "x"],
    });
    expect(takeAccountFlag(["--account", "acme"])).toHaveProperty("error");
    expect(takeAccountFlag(["--account"])).toHaveProperty("error");
  });
});

describe("prompts and openers on every platform (cli/terminal.ts)", () => {
  const url = "https://example.com/a?b=1&c=2";

  it("opens a URL with the platform's own opener, or only prints it", () => {
    expect(openerCommand(url, "darwin", undefined, none)).toEqual(["open", url]);
    expect(openerCommand(url, "darwin", "Google Chrome", none)).toEqual([
      "open",
      "-a",
      "Google Chrome",
      url,
    ]);
    expect(openerCommand(url, "linux", undefined, has)).toEqual(["xdg-open", url]);
    // REMY_ID_BROWSER names an app on macOS only; elsewhere the platform's opener.
    expect(openerCommand(url, "linux", "firefox", has)).toEqual(["xdg-open", url]);
    expect(openerCommand(url, "linux", undefined, none)).toBeNull();
    expect(openerCommand(url, "win32", undefined, none)).toEqual([
      "cmd",
      "/c",
      "start",
      '""',
      "https://example.com/a?b=1^&c=2",
    ]);
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(openerCommand(url, platform, "none", has)).toBeNull();
    }
  });

  it("copies only with macOS's pbcopy, and stops child processes per platform", () => {
    expect(clipboardCommand("darwin")).toEqual(["pbcopy"]);
    expect(clipboardCommand("linux")).toBeNull();
    expect(clipboardCommand("win32")).toBeNull();
    expect(treeKillPlan("win32", has)).toBe("taskkill");
    expect(treeKillPlan("linux", has)).toBe("pgrep");
    expect(treeKillPlan("linux", none)).toBe("single");
  });
});
