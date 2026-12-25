// Remy ID's move from fnox + NodeWarden to Sigillo (plans/secrets.md), on a fake Sigillo
// (tests/_fake-sigillo.ts) and a keychain in memory: the client (cli/sigillo.ts), the target
// runner's choice and merge (cli/target-args.ts), store / remove / restore with the removed value
// kept on this Mac, the move and its comparison (cli/secrets-move-plan.ts), and the words each vault
// gets (cli/vault-words.ts). No value ever appears in a message.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { memoryKeychain } from "../cli/keychain";
import { compareSecrets, moveSecrets } from "../cli/secrets-move-plan";
import {
  REMOVED_SERVICE,
  TOKEN_SERVICE,
  removeSecret,
  removedAccount,
  restoreSecret,
  sigilloClient,
  sigilloToken,
} from "../cli/sigillo";
import {
  MANAGED_SECRET_NAMES,
  PROJECT_SECRET_NAMES,
  targetSecretSpecs,
} from "../cli/secret-manifest";
import {
  fnoxManagedNames,
  fnoxProjectNames,
  fnoxTargetSecrets,
  pickVault,
  sigilloValues,
} from "../cli/target-args";
import type { FnoxSecret } from "../cli/target-args";
import { vaultKind, vaultWords } from "../cli/vault-words";
import { SHARED_SECRETS } from "../src/lib/deploy-targets";
import { FAKE_SIGILLO_ORIGIN, fakeSigillo } from "./_fake-sigillo";
import { ACME_PRODUCTION, ACME_STAGING } from "./_instance";

// Another operator's instance (tests/_instance.ts): its Sigillo project is its service, acme-id.
const STAGING = ACME_STAGING;
const PRODUCTION = ACME_PRODUCTION;
const FNOX_TOML = readFileSync(new URL("../fnox.toml", import.meta.url), "utf8");
const SECRET = "s3cr3t-value-never-printed";

/** A fake Sigillo laid out as plans/secrets.md says: acme-id (production, staging) and shared. */
function world() {
  const sigillo = fakeSigillo();
  const remyId = sigillo.addProject("acme-id", ["production", "staging"]);
  const shared = sigillo.addProject("shared", ["production"]);
  const options = { origin: FAKE_SIGILLO_ORIGIN, fetch: sigillo.fetch };
  return {
    sigillo,
    tokens: { remyId, shared },
    staging: sigilloClient(STAGING.secrets, remyId, options),
    production: sigilloClient(PRODUCTION.secrets, remyId, options),
    shared: sigilloClient(SHARED_SECRETS, shared, options),
    options,
  };
}

function byName(list: Array<FnoxSecret>): Map<string, FnoxSecret> {
  return new Map(list.map((secret) => [secret.name, secret]));
}

async function errorOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected a failure");
}

describe("the Sigillo client (cli/sigillo.ts)", () => {
  it("sets, reads, downloads and removes in one environment, by the token's project", async () => {
    const w = world();
    await w.staging.set({ BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: "a@example.com" });
    expect(await w.staging.get("BETTER_AUTH_SECRET")).toBe(SECRET);
    expect(await w.staging.get("NOPE")).toBeNull();
    expect(await w.staging.download()).toEqual({
      BETTER_AUTH_SECRET: SECRET,
      ADMIN_EMAILS: "a@example.com",
    });
    // Staging's values stay in staging.
    expect(await w.production.download()).toEqual({});
    await w.staging.remove("ADMIN_EMAILS");
    expect(w.sigillo.secrets("acme-id", "staging")).toEqual({ BETTER_AUTH_SECRET: SECRET });
    // Each client checks its token once (staging's and production's), then uses the environment's id.
    expect(w.sigillo.requests.filter((r) => r === "GET /api/v0/projects")).toHaveLength(2);
    expect(w.sigillo.requests.at(-1)).toMatch(
      /^DELETE \/api\/v0\/projects\/prj\d+\/environments\/env\d+\/secrets\/ADMIN_EMAILS$/,
    );
  });

  it("refuses a token of another project, and says which", async () => {
    const w = world();
    const swapped = sigilloClient(STAGING.secrets, w.tokens.shared, w.options);
    const message = await errorOf(swapped.download());
    expect(message).toContain('belongs to Sigillo project "shared", not acme-id');
    expect(message).toContain("security add-generic-password -U -s sigillo-token -a acme-id -w");
  });

  it("says when the environment is missing or the token may not use it", async () => {
    const sigillo = fakeSigillo();
    const defaults = sigillo.addProject("acme-id", ["dev", "preview", "prod"]);
    const options = { origin: FAKE_SIGILLO_ORIGIN, fetch: sigillo.fetch };
    expect(await errorOf(sigilloClient(STAGING.secrets, defaults, options).download())).toContain(
      "has no environment staging the token may use (it has: dev, preview, prod)",
    );
    const limited = sigillo.addProject("acme-id", ["production", "staging"], ["production"]);
    expect(await errorOf(sigilloClient(STAGING.secrets, limited, options).download())).toContain(
      "(it has: production)",
    );
  });

  it("turns a refused token, an outage and a broken answer into plain words", async () => {
    const w = world();
    const unknown = sigilloClient(STAGING.secrets, "sig_deleted", w.options);
    expect(await errorOf(unknown.download())).toContain(
      "Sigillo refused the acme-id token in this Mac's keychain",
    );
    const offline = sigilloClient(STAGING.secrets, w.tokens.remyId, {
      origin: FAKE_SIGILLO_ORIGIN,
      fetch: () => Promise.reject(new Error("connect ECONNREFUSED")),
    });
    expect(await errorOf(offline.download())).toBe(
      `Sigillo (${FAKE_SIGILLO_ORIGIN}) is not answering: connect ECONNREFUSED`,
    );
    await w.staging.download();
    w.sigillo.failNext = 500;
    const broken = await errorOf(w.staging.set({ A: SECRET }));
    expect(broken).toBe("Sigillo acme-id/staging: HTTP 500: broken");
    expect(broken).not.toContain(SECRET);
  });

  it("reads tokens from the keychain (service sigillo-token, account = the project)", () => {
    const keychain = memoryKeychain({ [`${TOKEN_SERVICE} acme-id`]: " sig_abc \n" });
    expect(sigilloToken(keychain, "acme-id")).toBe("sig_abc");
    expect(sigilloToken(keychain, "shared")).toBeNull();
  });
});

describe("store, remove and restore (the Setup CLI on Sigillo)", () => {
  it("keeps a removed value in the keychain, then puts it back", async () => {
    const w = world();
    const keychain = memoryKeychain();
    await w.staging.set({ GOOGLE_CLIENT_SECRET: SECRET });
    expect(await removeSecret(w.staging, keychain, "GOOGLE_CLIENT_SECRET")).toBe("removed");
    expect(w.sigillo.secrets("acme-id", "staging")).toEqual({});
    const account = removedAccount(STAGING.secrets, "GOOGLE_CLIENT_SECRET");
    expect(account).toBe("acme-id/staging/GOOGLE_CLIENT_SECRET");
    // Kept as base64, so `security -i` can take it whatever it holds.
    expect(keychain.read(REMOVED_SERVICE, account)).toBe(btoa(SECRET));
    // Sigillo keeps the old value in its log too, but no token route reads it back.
    expect(w.sigillo.events.map((e) => e.op)).toEqual(["set", "delete"]);

    expect(await restoreSecret(w.staging, keychain, "GOOGLE_CLIENT_SECRET")).toBe("restored");
    expect(w.sigillo.secrets("acme-id", "staging")).toEqual({ GOOGLE_CLIENT_SECRET: SECRET });
    expect(keychain.items.size).toBe(0);
    expect(await restoreSecret(w.staging, keychain, "GOOGLE_CLIENT_SECRET")).toBe("none");
  });

  it("says absent for a name Sigillo doesn't hold, and keeps nothing", async () => {
    const w = world();
    const keychain = memoryKeychain();
    expect(await removeSecret(w.staging, keychain, "APPLE_KEY_ID")).toBe("absent");
    expect(keychain.items.size).toBe(0);
    expect(w.sigillo.events).toEqual([]);
  });

  it("never overwrites a newer value on restore", async () => {
    const w = world();
    const keychain = memoryKeychain();
    await w.staging.set({ MCP_CLIENT_SECRET: "old" });
    await removeSecret(w.staging, keychain, "MCP_CLIENT_SECRET");
    await w.staging.set({ MCP_CLIENT_SECRET: "new" });
    expect(await restoreSecret(w.staging, keychain, "MCP_CLIENT_SECRET")).toBe("conflict");
    expect(w.sigillo.secrets("acme-id", "staging")).toEqual({ MCP_CLIENT_SECRET: "new" });
    expect(keychain.items.size).toBe(1);
    // Put back by hand to the same value: the kept copy goes.
    await w.staging.set({ MCP_CLIENT_SECRET: "old" });
    expect(await restoreSecret(w.staging, keychain, "MCP_CLIENT_SECRET")).toBe("same");
    expect(keychain.items.size).toBe(0);
  });

  it("removes from one target's environment only", async () => {
    const w = world();
    const keychain = memoryKeychain();
    await w.production.set({ TURNSTILE_SECRET_KEY: "prod" });
    await w.staging.set({ TURNSTILE_SECRET_KEY: "stag" });
    await removeSecret(w.staging, keychain, "TURNSTILE_SECRET_KEY");
    expect(w.sigillo.secrets("acme-id", "production")).toEqual({ TURNSTILE_SECRET_KEY: "prod" });
    expect([...keychain.items.keys()]).toEqual([
      "sigillo-removed acme-id/staging/TURNSTILE_SECRET_KEY",
    ]);
  });
});

describe("the target runner's choice and merge (cli/target-args.ts)", () => {
  const projects = { project: "acme-id", shared: "shared" };

  it("reads Sigillo only with both tokens, fnox otherwise, nothing with --no-vault", () => {
    const both = { project: true, shared: true };
    expect(pickVault({ vault: true, fnox: false }, both, projects)).toEqual({ vault: "sigillo" });
    expect(
      pickVault({ vault: true, fnox: false }, { project: false, shared: false }, projects),
    ).toEqual({ vault: "fnox" });
    // `bun run secrets:move` reads fnox past the tokens.
    expect(pickVault({ vault: true, fnox: true }, both, projects)).toEqual({ vault: "fnox" });
    expect(pickVault({ vault: false, fnox: false }, both, projects)).toEqual({ vault: "none" });
    const half = pickVault(
      { vault: true, fnox: false },
      { project: true, shared: false },
      projects,
    );
    expect(half.vault).toBe("fnox");
    expect(half.note).toContain("has Sigillo's acme-id token but not its shared one");
  });

  it("lists what each fnox profile hands a command, as fnox resolves it", () => {
    const production = fnoxTargetSecrets(FNOX_TOML, PRODUCTION.fnoxProfile);
    const staging = fnoxTargetSecrets(FNOX_TOML, STAGING.fnoxProfile);
    const p = byName(production);
    const s = byName(staging);
    expect(p.get("CLOUDFLARE_API_TOKEN")).toEqual({
      name: "CLOUDFLARE_API_TOKEN",
      from: "shared",
      ifMissing: "error",
    });
    expect(p.get("CLOUDFLARE_OBSERVABILITY_TOKEN")?.ifMissing).toBe("ignore");
    expect(p.get("BETTER_AUTH_SECRET")).toEqual({
      name: "BETTER_AUTH_SECRET",
      from: "project",
      ifMissing: "warn",
    });
    expect(p.get("REMY_ID_TARGET")).toMatchObject({ from: "default", value: "production" });
    expect(p.has("TEST_SIGN_IN")).toBe(false);
    // Staging's profile over the base: its own target name, and test sign-in on.
    expect(s.get("REMY_ID_TARGET")).toMatchObject({ from: "default", value: "staging" });
    expect(s.get("TEST_SIGN_IN")).toMatchObject({ from: "default", value: "on" });
    expect([...s.keys()].filter((name) => !p.has(name))).toEqual(["TEST_SIGN_IN"]);
    // Every name fnox.toml manages is read, and its project names are the target's own place.
    expect([...new Set([...p.keys(), ...s.keys()])].sort()).toEqual(fnoxManagedNames(FNOX_TOML));
    expect(staging.filter((x) => x.from === "project").map((x) => x.name)).toEqual(
      fnoxProjectNames(FNOX_TOML),
    );
    // The typed manifest (used by Sigillo, deploy, and the standalone binary) matches fnox.toml.
    expect(targetSecretSpecs(PRODUCTION)).toEqual(production);
    expect(targetSecretSpecs(STAGING)).toEqual(staging);
    expect(MANAGED_SECRET_NAMES).toEqual(fnoxManagedNames(FNOX_TOML));
    expect(PROJECT_SECRET_NAMES).toEqual(fnoxProjectNames(FNOX_TOML));
  });

  it("hands each name from its own place, and names exactly what is missing", () => {
    const listed = fnoxTargetSecrets(FNOX_TOML, STAGING.fnoxProfile);
    const merged = sigilloValues(
      listed,
      { BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: "a@example.com", NOT_LISTED: "x" },
      { CLOUDFLARE_API_TOKEN: "cf", BETTER_AUTH_SECRET: "from-shared-never" },
    );
    expect(merged.env).toMatchObject({
      BETTER_AUTH_SECRET: SECRET,
      ADMIN_EMAILS: "a@example.com",
      CLOUDFLARE_API_TOKEN: "cf",
      REMY_ID_TARGET: "staging",
      TEST_SIGN_IN: "on",
    });
    // Only names fnox.toml lists, each from its own place.
    expect(merged.env).not.toHaveProperty("NOT_LISTED");
    // Required names stop the command; warn names are named; ignore names are silent.
    expect(merged.missing).toEqual(["CLOUDFLARE_ACCOUNT_ID"]);
    expect(merged.warned).toContain("GOOGLE_CLIENT_ID");
    expect(merged.warned).not.toContain("CLOUDFLARE_OBSERVABILITY_TOKEN");
    expect(merged.warned).not.toContain("BETTER_AUTH_SECRET");
  });
});

describe("the move (cli/secrets-move-plan.ts)", () => {
  const listed = fnoxTargetSecrets(FNOX_TOML, STAGING.fnoxProfile);
  const fnoxEnv = {
    BETTER_AUTH_SECRET: SECRET,
    ADMIN_EMAILS: "a@example.com",
    CLOUDFLARE_API_TOKEN: "cf-token",
    CLOUDFLARE_ACCOUNT_ID: "acct",
    REMY_ID_TARGET: "staging",
    TEST_SIGN_IN: "on",
    PATH: "/bin",
  };

  function run(w: ReturnType<typeof world>, options = { check: false, overwrite: false }) {
    const lines: Array<string> = [];
    const done = moveSecrets(
      { listed, fnox: fnoxEnv, project: w.staging, shared: w.shared, say: (l) => lines.push(l) },
      options,
    );
    return { done, lines };
  }

  it("copies every value into its place, then finds them the same", async () => {
    const w = world();
    const first = run(w);
    const result = await first.done;
    expect(result.ok).toBe(true);
    expect(w.sigillo.secrets("acme-id", "staging")).toEqual({
      ADMIN_EMAILS: "a@example.com",
      BETTER_AUTH_SECRET: SECRET,
    });
    expect(w.sigillo.secrets("shared", "production")).toEqual({
      CLOUDFLARE_ACCOUNT_ID: "acct",
      CLOUDFLARE_API_TOKEN: "cf-token",
    });
    // Defaults stay in fnox.toml; nothing else of the environment goes.
    expect(result.wrote.sort()).toEqual([
      "ADMIN_EMAILS",
      "BETTER_AUTH_SECRET",
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_API_TOKEN",
    ]);
    expect(result.comparison.neither).toContain("GOOGLE_CLIENT_ID");
    expect(first.lines.join("\n")).not.toContain(SECRET);
    expect(first.lines.join("\n")).not.toContain("cf-token");

    // Again: nothing to write, still the same.
    const events = w.sigillo.events.length;
    const again = await run(w).done;
    expect(again).toMatchObject({ ok: true, wrote: [] });
    expect(w.sigillo.events).toHaveLength(events);
  });

  it("keeps and reports a value Sigillo holds differently, unless told to overwrite", async () => {
    const w = world();
    await w.staging.set({ ADMIN_EMAILS: "b@example.com", EXTRA: "x" });
    const kept = run(w);
    const result = await kept.done;
    expect(result.ok).toBe(false);
    expect(result.comparison.differ).toEqual(["ADMIN_EMAILS"]);
    expect(w.sigillo.secrets("acme-id", "staging").ADMIN_EMAILS).toBe("b@example.com");
    expect(kept.lines).toContain(
      "DIFF values differ: ADMIN_EMAILS (Sigillo's kept; --overwrite replaces them with NodeWarden's)",
    );
    expect(kept.lines).toContain("--   also in Sigillo acme-id/staging, not in fnox.toml: EXTRA");

    const replaced = await run(w, { check: false, overwrite: true }).done;
    expect(replaced.ok).toBe(true);
    expect(w.sigillo.secrets("acme-id", "staging").ADMIN_EMAILS).toBe("a@example.com");
  });

  it("only compares with --check, and reports what is only on one side", async () => {
    const w = world();
    await w.staging.set({ GOOGLE_CLIENT_ID: "g" });
    const check = run(w, { check: true, overwrite: false });
    const result = await check.done;
    expect(result.ok).toBe(false);
    expect(result.wrote).toEqual([]);
    expect(w.sigillo.events.filter((e) => e.op === "set")).toHaveLength(1);
    expect(result.comparison.onlySigillo).toEqual(["GOOGLE_CLIENT_ID"]);
    expect(result.comparison.onlyFnox).toEqual(
      expect.arrayContaining(["BETTER_AUTH_SECRET", "CLOUDFLARE_API_TOKEN"]),
    );
  });

  it("compares by value hash, never by printing", () => {
    const one = [{ name: "A", from: "project", ifMissing: "warn" }] as const;
    expect(compareSecrets(one, { A: "x" }, { A: "x" }, {}).same).toEqual(["A"]);
    expect(compareSecrets(one, { A: "x" }, { A: "y" }, {}).differ).toEqual(["A"]);
    expect(compareSecrets(one, {}, {}, {}).neither).toEqual(["A"]);
  });
});

describe("the vault's words (cli/vault-words.ts)", () => {
  it("names the vault the runner read, and how to undo a removal in it", () => {
    expect(vaultKind({ REMY_ID_VAULT: "sigillo" })).toBe("sigillo");
    expect(vaultKind({})).toBe("nodewarden");
    const nodewarden = vaultWords("nodewarden", STAGING);
    expect(nodewarden.place).toBe("NodeWarden (Projects/acme-id-staging)");
    expect(nodewarden.undo(["A", "B"])).toBe(
      "restore A and B from NodeWarden's Trash in the web vault",
    );
    const sigillo = vaultWords("sigillo", STAGING);
    expect(sigillo.place).toBe("Sigillo (acme-id/staging)");
    expect(sigillo.removedTo).toBe("this Mac's keychain (sigillo-removed), until put back");
    expect(sigillo.undo(["A", "B"])).toBe(
      "put A and B back into Sigillo with `bun run secrets:restore -- A B --target staging`",
    );
    expect(vaultWords("sigillo", PRODUCTION).undo(["A"])).toBe(
      "put A back into Sigillo with `bun run secrets:restore -- A`",
    );
  });
});
