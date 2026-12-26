// The secrets store (cli/secret-store.ts; plans/product.md stage 3): one interface, three kinds,
// each run here against a fake (a temporary folder, a recording spawn, a fake Sigillo and an
// in-memory keychain). These pin:
//   - which store the runner reads: the instance's kind, REMY_ID_VAULT over it for one run, and on
//     a fnox instance (ours) exactly the decisions it made before stores had kinds;
//   - the env store: values in a 0600 file per target beside the instance file, a remove keeping the
//     value in a 0600 removed-values file, a restore putting it back, the shell winning;
//   - the fnox store: the very same `mise run vault:*` commands, environment and outcomes as before;
//   - the Sigillo store: the same API calls, the removed value kept in the keychain.
// Nothing here prints or logs a value.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  envFileKeptNames,
  envFileRemove,
  envFileRestore,
  envFileSet,
  envStoreEnv,
  envStoreFiles,
  parseEnvFile,
  readEnvFile,
  renderEnvFile,
} from "../cli/lib/env-store";
import { memoryKeychain } from "../cli/lib/keychain";
import {
  envStore,
  fnoxStore,
  pickStore,
  sigilloStore,
  storeOverride,
} from "../cli/lib/secret-store";
import type { Spawned } from "../cli/lib/secret-store";
import { REMOVED_SERVICE, removedAccount, sigilloClient } from "../cli/lib/sigillo";
import { pickVault } from "../cli/lib/target-args";
import { vaultKind, vaultWords } from "../cli/lib/vault-words";
import { INSTANCE } from "../server/lib/setup/instance";
import { FAKE_SIGILLO_ORIGIN, fakeSigillo } from "./_fake-sigillo";
import { ACME_STAGING } from "./_instance";

const STAGING = ACME_STAGING;
const SECRET = 's3cr3t value, with "quotes"\nand a line break';
const PROJECTS = { project: "acme-id", shared: "shared" };
const BOTH = { project: true, shared: true };
const NONE = { project: false, shared: false };

const dirs: Array<string> = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "remy-id-store-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

class Stopped extends Error {}
const stop = (message: string): never => {
  throw new Stopped(message);
};

/** The permission bits of a file or folder (POSIX only: Windows keeps its own). */
function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

describe("which store the runner reads (pickStore)", () => {
  const vault = { vault: true, fnox: false };

  it("on a fnox instance (ours) decides exactly as before stores had kinds", () => {
    for (const options of [vault, { vault: true, fnox: true }, { vault: false, fnox: false }]) {
      for (const tokens of [
        BOTH,
        NONE,
        { project: true, shared: false },
        { project: false, shared: true },
      ]) {
        const store = pickStore(options, "fnox", null, tokens, PROJECTS);
        const before = pickVault(options, tokens, PROJECTS);
        expect("error" in store, JSON.stringify({ options, tokens })).toBe(false);
        if (!("error" in store)) {
          expect(store.store, JSON.stringify({ options, tokens })).toBe(before.vault);
          expect("note" in store ? store.note : undefined).toBe(before.note);
        }
      }
    }
    // Ours is a sigillo instance: requires both keychain tokens, refuses without them.
    expect(INSTANCE.secretsStore).toBe("sigillo");
    expect(pickStore(vault, INSTANCE.secretsStore, null, BOTH, PROJECTS)).toEqual({
      store: "sigillo",
    });
    expect(pickStore(vault, INSTANCE.secretsStore, null, NONE, PROJECTS)).toHaveProperty("error");
  });

  it("reads the env store for an env instance, never the keychain's Sigillo", () => {
    expect(pickStore(vault, "env", null, BOTH, PROJECTS)).toEqual({ store: "env" });
    expect(pickStore(vault, "env", null, NONE, PROJECTS)).toEqual({ store: "env" });
    expect(pickStore({ vault: false, fnox: false }, "env", null, NONE, PROJECTS)).toEqual({
      store: "none",
    });
  });

  it("lets REMY_ID_VAULT pick another store for one run", () => {
    expect(pickStore(vault, "fnox", "env", BOTH, PROJECTS)).toEqual({ store: "env" });
    expect(pickStore(vault, "env", "fnox", NONE, PROJECTS)).toEqual({ store: "fnox" });
    // `nodewarden` (what the runner hands a command that read fnox) means fnox, past Sigillo.
    expect(pickStore(vault, "fnox", "nodewarden", BOTH, PROJECTS)).toEqual({ store: "fnox" });
    expect(pickStore(vault, "env", "sigillo", BOTH, PROJECTS)).toEqual({ store: "sigillo" });
    expect(storeOverride(" ENV ")).toBe("env");
    expect(storeOverride("nodewarden")).toBe("nodewarden");
    expect(storeOverride("")).toBeNull();
    expect(storeOverride("bitwarden")).toBeNull();
  });

  it("refuses Sigillo without both tokens, naming what is missing", () => {
    const refused = pickStore(vault, "sigillo", null, { project: true, shared: false }, PROJECTS);
    expect(refused).toHaveProperty("error");
    expect("error" in refused ? refused.error : "").toContain("no Sigillo token for shared");
    expect("error" in refused ? refused.error : "").toContain("REMY_ID_VAULT=env");
  });
});

describe("the env store's file (cli/env-store.ts)", () => {
  it("writes NAME=value lines that read back exactly, odd values quoted", () => {
    const values = { PLAIN: "abc-123_x@y.z/+=", ODD: SECRET, EMPTY: "" };
    const text = renderEnvFile(values, "header\nline two");
    expect(text.startsWith("# header\n# line two\n")).toBe(true);
    expect(text).toContain("PLAIN=abc-123_x@y.z/+=\n");
    expect(parseEnvFile(text)).toEqual(values);
    // What a person writes by hand reads too.
    expect(parseEnvFile("export A=1\n# note\nB='two words'\n\nC=\"x\\ny\"\nbad line\n")).toEqual({
      A: "1",
      B: "two words",
      C: "x\ny",
    });
  });

  it("stores values readable by their owner only, in a folder git ignores", () => {
    const files = envStoreFiles(tempHome(), "staging");
    expect(files.values.endsWith(join(".remy-id", "staging.env"))).toBe(true);
    envFileSet(files, "BETTER_AUTH_SECRET", SECRET);
    envFileSet(files, "ADMIN_EMAILS", "a@example.com,b@example.com");
    expect(readEnvFile(files.values)).toEqual({
      ADMIN_EMAILS: "a@example.com,b@example.com",
      BETTER_AUTH_SECRET: SECRET,
    });
    expect(readFileSync(join(files.dir, ".gitignore"), "utf8")).toContain("*");
    if (process.platform !== "win32") {
      expect(mode(files.values)).toBe(0o600);
      expect(mode(files.dir)).toBe(0o700);
    }
  });

  it("keeps a removed value until a restore puts it back (the round trip)", () => {
    const files = envStoreFiles(tempHome(), "staging");
    envFileSet(files, "TURNSTILE_SECRET_KEY", SECRET);
    expect(envFileRemove(files, "TURNSTILE_SECRET_KEY")).toBe("removed");
    expect(readEnvFile(files.values)).toEqual({});
    expect(readEnvFile(files.removed)).toEqual({ TURNSTILE_SECRET_KEY: SECRET });
    if (process.platform !== "win32") {
      expect(mode(files.removed)).toBe(0o600);
    }
    expect(envFileRemove(files, "TURNSTILE_SECRET_KEY")).toBe("absent");
    expect(envFileKeptNames(files)).toEqual(["TURNSTILE_SECRET_KEY"]);

    expect(envFileRestore(files, "TURNSTILE_SECRET_KEY")).toBe("restored");
    expect(readEnvFile(files.values)).toEqual({ TURNSTILE_SECRET_KEY: SECRET });
    expect(envFileKeptNames(files)).toEqual([]);
    expect(envFileRestore(files, "TURNSTILE_SECRET_KEY")).toBe("none");

    // A newer value is never overwritten; the same one just drops the kept copy.
    envFileRemove(files, "TURNSTILE_SECRET_KEY");
    envFileSet(files, "TURNSTILE_SECRET_KEY", "newer");
    expect(envFileRestore(files, "TURNSTILE_SECRET_KEY")).toBe("conflict");
    expect(readEnvFile(files.values).TURNSTILE_SECRET_KEY).toBe("newer");
    envFileSet(files, "TURNSTILE_SECRET_KEY", SECRET);
    expect(envFileRestore(files, "TURNSTILE_SECRET_KEY")).toBe("same");
    expect(envFileKeptNames(files)).toEqual([]);
  });

  it("hands a command the shell's environment with the file under it: the shell wins", () => {
    const { env, differs } = envStoreEnv(
      { PATH: "/bin", ADMIN_EMAILS: "shell@example.com", EMPTY: "" },
      {
        ADMIN_EMAILS: "file@example.com",
        BETTER_AUTH_SECRET: SECRET,
        EMPTY: "x",
        REMY_ID_TARGET: "x",
      },
      ["REMY_ID_TARGET"],
    );
    expect(env).toEqual({
      PATH: "/bin",
      ADMIN_EMAILS: "shell@example.com",
      BETTER_AUTH_SECRET: SECRET,
      EMPTY: "x",
    });
    expect(differs).toEqual(["ADMIN_EMAILS"]);
  });
});

describe("the three stores behind vaultSet and vaultRemove", () => {
  it("env: stores in the target's file and this run's environment, removes into the kept file", async () => {
    const files = envStoreFiles(tempHome(), STAGING.name);
    const said: Array<string> = [];
    const processEnv: Record<string, string | undefined> = { FROM_SHELL: "x" };
    const store = envStore({
      target: STAGING,
      files,
      shown: ".remy-id/staging.env",
      say: (line) => said.push(line),
      stop,
      processEnv,
    });
    expect(store.kind).toBe("env");
    await store.set("GOOGLE_CLIENT_SECRET", SECRET, STAGING.vaultFolder);
    expect(processEnv.GOOGLE_CLIENT_SECRET).toBe(SECRET);
    expect(readEnvFile(files.values)).toEqual({ GOOGLE_CLIENT_SECRET: SECRET });
    expect(await store.remove("GOOGLE_CLIENT_SECRET", STAGING.vaultFolder)).toBe("removed");
    expect(processEnv.GOOGLE_CLIENT_SECRET).toBeUndefined();
    expect(readEnvFile(files.removed)).toEqual({ GOOGLE_CLIENT_SECRET: SECRET });
    // Only in the shell: the shell's to unset, and said so.
    expect(await store.remove("FROM_SHELL", STAGING.vaultFolder)).toBe("absent");
    expect(said.join("\n")).toContain("FROM_SHELL is set in your shell's environment");
    // Another target's folder is never written from here.
    await expect(async () => store.set("X", "y", "Projects/other")).rejects.toThrow(Stopped);
    expect(said.join("\n")).not.toContain(SECRET);
  });

  it("fnox: the same `mise run vault:*` commands, environment and outcomes as before", async () => {
    const calls: Array<{
      cmd: Array<string>;
      env: Record<string, string | undefined>;
      stdin: string;
      stderr: string;
    }> = [];
    let exit = 0;
    let stderr = "";
    const processEnv: Record<string, string | undefined> = { KEEP: "1", OLD: "v" };
    const said: Array<string> = [];
    const store = fnoxStore({
      cwd: "/checkout",
      env: { PATH: "/bin" },
      stdout: () => "inherit",
      spawn: (cmd, options): Spawned => {
        calls.push({ cmd, env: options.env, stdin: options.stdin, stderr: options.stderr });
        return {
          pid: 1,
          exited: Promise.resolve(exit),
          ...(options.stderr === "pipe" ? { stderr: Promise.resolve(stderr) } : null),
        };
      },
      killTree: () => {},
      diagnosis: () => Promise.resolve("diagnosis"),
      say: (line) => said.push(line),
      stop,
      ownFolder: "Projects/acme-id-staging",
      processEnv,
    });
    await store.set("ADMIN_EMAILS", "a@example.com", "Projects/acme-id-staging");
    expect(calls[0]).toEqual({
      cmd: ["mise", "run", "vault:set", "ADMIN_EMAILS", "--folder", "Projects/acme-id-staging"],
      env: { PATH: "/bin", VAULT_VALUE: "a@example.com", FNOX_NON_INTERACTIVE: "1" },
      stdin: "inherit",
      stderr: "inherit",
    });
    expect(said[0]).toBe("...  storing ADMIN_EMAILS in NodeWarden (Projects/acme-id-staging)");
    expect(processEnv.ADMIN_EMAILS).toBe("a@example.com");
    // Another folder (another app's) leaves this run's environment alone.
    await store.set("OTHER", "x", "Projects/other-app");
    expect(processEnv.OTHER).toBeUndefined();

    expect(await store.remove("OLD", "Projects/acme-id-staging")).toBe("removed");
    expect(calls.at(-1)).toEqual({
      cmd: ["mise", "run", "vault:remove", "OLD", "--folder", "Projects/acme-id-staging"],
      env: { PATH: "/bin", FNOX_NON_INTERACTIVE: "1" },
      stdin: "ignore",
      stderr: "pipe",
    });
    expect(processEnv.OLD).toBeUndefined();
    exit = 3;
    expect(await store.remove("GONE", "Projects/acme-id-staging")).toBe("absent");
    exit = 1;
    stderr = "mise ERROR no task vault:remove found";
    expect(await store.remove("X", "Projects/acme-id-staging")).toBe("unavailable");
    stderr = "boom";
    await expect(store.remove("X", "Projects/acme-id-staging")).rejects.toThrow(
      "mise run vault:remove X failed (exit 1):\nboom",
    );
    await expect(store.set("X", "y", "Projects/acme-id-staging")).rejects.toThrow(
      "mise run vault:set X failed (exit 1).",
    );
    expect(processEnv.KEEP).toBe("1");
  });

  it("fnox: a hung vault task is killed with its children, and the vault is diagnosed", async () => {
    const killed: Array<number> = [];
    const store = fnoxStore({
      cwd: "/checkout",
      env: {},
      stdout: () => 2,
      spawn: () => ({
        pid: 42,
        exited: new Promise<number>((resolve) => {
          setTimeout(() => resolve(143), 30);
        }),
      }),
      killTree: (pid) => killed.push(pid),
      diagnosis: () => Promise.resolve("NodeWarden is locked on this Mac: mise run vault:unlock"),
      say: () => {},
      stop,
      ownFolder: "F",
      processEnv: {},
      timeoutMs: 5,
    });
    await expect(store.set("A", "b", "F")).rejects.toThrow(
      "mise run vault:set A timed out after 60s. NodeWarden is locked on this Mac: mise run vault:unlock",
    );
    expect(killed).toEqual([42]);
  });

  it("sigillo: the same API calls, the removed value kept in the keychain", async () => {
    const sigillo = fakeSigillo();
    const token = sigillo.addProject("acme-id", ["production", "staging"]);
    const keychain = memoryKeychain();
    const processEnv: Record<string, string | undefined> = {};
    const client = sigilloClient(STAGING.secrets, token, {
      origin: FAKE_SIGILLO_ORIGIN,
      fetch: sigillo.fetch,
    });
    const store = sigilloStore({
      target: STAGING,
      client: () => client,
      keychain,
      place: "Sigillo (acme-id/staging)",
      say: () => {},
      stop,
      processEnv,
    });
    await store.set("MCP_CLIENT_SECRET", SECRET, STAGING.vaultFolder);
    expect(sigillo.secrets("acme-id", "staging")).toEqual({ MCP_CLIENT_SECRET: SECRET });
    expect(processEnv.MCP_CLIENT_SECRET).toBe(SECRET);
    expect(await store.remove("MCP_CLIENT_SECRET", STAGING.vaultFolder)).toBe("removed");
    expect(sigillo.secrets("acme-id", "staging")).toEqual({});
    expect(
      keychain.read(REMOVED_SERVICE, removedAccount(STAGING.secrets, "MCP_CLIENT_SECRET")),
    ).not.toBeNull();
    expect(await store.remove("MCP_CLIENT_SECRET", STAGING.vaultFolder)).toBe("absent");
    await expect(store.set("X", "y", "Projects/other")).rejects.toThrow(
      "Sigillo holds only staging's own secrets",
    );
    // Requests carry no values.
    expect(sigillo.requests.join("\n")).not.toContain(SECRET);
  });
});

describe("the store's words (cli/vault-words.ts)", () => {
  it("names the env store's file and how a removed value comes back", () => {
    expect(vaultKind({ REMY_ID_VAULT: "env" })).toBe("env");
    expect(vaultKind({ REMY_ID_VAULT: "sigillo" })).toBe("sigillo");
    expect(vaultKind({})).toBe("nodewarden");
    const words = vaultWords("env", STAGING, {
      values: ".remy-id/staging.env",
      removed: ".remy-id/staging.removed.env",
    });
    expect(words.place).toBe("the environment file (.remy-id/staging.env)");
    expect(words.removedTo).toBe(".remy-id/staging.removed.env, until put back");
    expect(words.undo(["A", "B"])).toBe(
      "put A and B back into .remy-id/staging.env with `bun run secrets:restore -- A B --target staging`",
    );
  });
});
