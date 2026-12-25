// The env store (plans/product.md stage 3; the default secrets store, `"secrets": {"store":
// "env"}` in remy-id.instance.json): a target's values come from the process environment, and what
// the Setup CLI makes or is given is written to a file per target beside the instance file, so the
// walk carries a value from one step to the next and the next run finds it:
//
//   .remy-id/<target>.env          the values (NAME=value lines; 0600, the folder 0700)
//   .remy-id/<target>.removed.env  values a remove took away, kept until `secrets:restore` puts
//                                  them back (the round-trip rule; NodeWarden keeps its Trash and
//                                  Sigillo the keychain for the same reason)
//   .remy-id/.gitignore            `*`, so the folder never reaches a git repository
//
// The target runner (cli/target.ts) hands a command the shell's environment with the target's file
// under it: a value in the shell wins, as with any .env file, and a different one in the file is
// named in a warning (never its value). Nothing here prints a value. No Bun-only APIs: tests load
// it with a temporary folder.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

/** The folder beside the instance file that holds every target's env store files. */
export const ENV_STORE_DIR = ".remy-id";

export interface EnvStoreFiles {
  /** The folder (`<instance home>/.remy-id`). */
  readonly dir: string;
  /** The target's values. */
  readonly values: string;
  /** Values removed from it, kept so they can be put back. */
  readonly removed: string;
}

/** The env store's files for one target, beside the instance file in `home`. */
export function envStoreFiles(home: string, target: string): EnvStoreFiles {
  const dir = join(home, ENV_STORE_DIR);
  return {
    dir,
    values: join(dir, `${target}.env`),
    removed: join(dir, `${target}.removed.env`),
  };
}

/** A path as a person reads it here: relative to the working folder when inside it. */
export function shownPath(path: string, cwd = process.cwd()): string {
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") && !rel.startsWith("/") ? rel : path;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A value written as it is; anything else is written as a JSON string (quotes, spaces, newlines). */
const PLAIN = /^[A-Za-z0-9_@.,:/+=%-]*$/;

/** Reads NAME=value lines (`export ` allowed, `#` comments, JSON-quoted values); last one wins. */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const body = line.startsWith("export ") ? line.slice(7).trimStart() : line;
    const eq = body.indexOf("=");
    const name = eq > 0 ? body.slice(0, eq).trim() : "";
    if (!NAME.test(name)) {
      continue;
    }
    const rest = body.slice(eq + 1);
    if (rest.startsWith('"')) {
      const end = closingQuote(rest);
      const literal = end > 0 ? rest.slice(0, end + 1) : rest;
      try {
        const parsed: unknown = JSON.parse(literal);
        if (typeof parsed === "string") {
          values[name] = parsed;
        }
      } catch {
        // A broken quoted value is left out rather than guessed at.
      }
    } else if (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2) {
      values[name] = rest.slice(1, -1);
    } else {
      values[name] = rest;
    }
  }
  return values;
}

/** Index of the closing unescaped double quote in a quoted env value, or -1 if malformed. */
function closingQuote(text: string): number {
  let escaped = false;
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === '"') {
      const trailing = text.slice(i + 1).trim();
      return trailing === "" || trailing.startsWith("#") ? i : -1;
    }
  }
  return -1;
}

/** The file's whole text: a header, then one NAME=value line per value, sorted by name. */
export function renderEnvFile(values: Readonly<Record<string, string>>, header: string): string {
  const lines = Object.keys(values)
    .filter((name) => NAME.test(name))
    .sort()
    .map((name) => {
      const value = values[name] ?? "";
      return `${name}=${PLAIN.test(value) ? value : JSON.stringify(value)}`;
    });
  return `${header
    .split("\n")
    .map((line) => `# ${line}`.trimEnd())
    .join("\n")}\n${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`;
}

/** A file's values, or none when it doesn't exist. */
export function readEnvFile(path: string): Record<string, string> {
  return existsSync(path) ? parseEnvFile(readFileSync(path, "utf8")) : {};
}

/** Makes the folder (0700) with a .gitignore that keeps all of it out of git. */
function ensureDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) {
    writeFileSync(ignore, "# Remy ID's env store: secrets, never committed.\n*\n");
  }
}

/** Atomically writes a file readable by its owner only (0600, also when it already existed). */
function writePrivate(path: string, text: string) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Windows keeps its own permissions: the folder is the user's.
  }
  renameSync(tmp, path);
}

const VALUES_HEADER =
  "Remy ID's env store for this target (written by the Setup CLI; keep it private, never commit it).\nValues set in your shell win over these.";
const REMOVED_HEADER =
  "Values the Setup CLI removed from this target's env store, kept until `secrets:restore` puts\nthem back. Delete this file once you are sure you won't need them.";

/** Stores one value in the target's file. */
export function envFileSet(files: EnvStoreFiles, name: string, value: string): void {
  ensureDir(files.dir);
  const values = readEnvFile(files.values);
  values[name] = value;
  writePrivate(files.values, renderEnvFile(values, VALUES_HEADER));
}

/**
 * Removes one value from the target's file, keeping it in the removed-values file first: "absent"
 * when the file had none (a value only in the shell is the shell's to remove).
 */
export function envFileRemove(files: EnvStoreFiles, name: string): "removed" | "absent" {
  const values = readEnvFile(files.values);
  const value = values[name];
  if (value === undefined) {
    return "absent";
  }
  ensureDir(files.dir);
  const kept = readEnvFile(files.removed);
  kept[name] = value;
  writePrivate(files.removed, renderEnvFile(kept, REMOVED_HEADER));
  delete values[name];
  writePrivate(files.values, renderEnvFile(values, VALUES_HEADER));
  return "removed";
}

/** The names a remove kept, so `secrets:restore` with no names puts them all back. */
export function envFileKeptNames(files: EnvStoreFiles): Array<string> {
  return Object.keys(readEnvFile(files.removed)).sort();
}

/**
 * Puts back a value envFileRemove kept, as Sigillo's restore does: "restored"; "same" when the file
 * holds that value again (the kept copy is dropped); "conflict" when it holds another value (left as
 * it is: the new one may be in use); "none" when nothing was kept.
 */
export function envFileRestore(
  files: EnvStoreFiles,
  name: string,
): "restored" | "same" | "conflict" | "none" {
  const kept = readEnvFile(files.removed);
  const value = kept[name];
  if (value === undefined) {
    return "none";
  }
  const values = readEnvFile(files.values);
  const now = values[name];
  if (now !== undefined && now !== value) {
    return "conflict";
  }
  ensureDir(files.dir);
  if (now === undefined) {
    values[name] = value;
    writePrivate(files.values, renderEnvFile(values, VALUES_HEADER));
  }
  delete kept[name];
  writePrivate(files.removed, renderEnvFile(kept, REMOVED_HEADER));
  return now === undefined ? "restored" : "same";
}

/**
 * The environment a command gets from the env store: the shell's, with the target's file under it
 * (a shell value wins). `differs`: names both hold with different values (warned, never printed).
 */
export function envStoreEnv(
  shell: Readonly<Record<string, string | undefined>>,
  file: Readonly<Record<string, string>>,
  reserved: ReadonlyArray<string> = [],
): { env: Record<string, string | undefined>; differs: Array<string> } {
  const env: Record<string, string | undefined> = { ...shell };
  const differs: Array<string> = [];
  for (const [name, value] of Object.entries(file)) {
    if (reserved.includes(name)) {
      continue;
    }
    const own = shell[name];
    if (own === undefined || own === "") {
      env[name] = value;
    } else if (own !== value) {
      differs.push(name);
    }
  }
  return { env, differs: differs.sort() };
}
