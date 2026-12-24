// The CLI, the oRPC contract and the pages never load database code (plans/typed-data.md): the CLI is
// a Bun program that calls the contract, and the contract and pages also run in the browser. This
// follows their imports and fails when one reaches `void/db` or a raw D1 query. Table definitions
// are not database code: `@schema` (Remy ID's tables) and `@auth-schema` (Better Auth's, generated
// by Void) only describe tables, and the contract imports both to derive its outputs with
// `createSelectSchema` (void/drizzle-zod).
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const ROOT = join(import.meta.dirname, "..");
const DATABASE_CODE = /from "void\/db"|\.prepare\(/;
const IMPORT = /(?:import|export)\s[^;]*?from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)/g;

function filesUnder(dir: string): Array<string> {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(ROOT, path)).isDirectory()) {
      return filesUnder(path);
    }
    return /\.tsx?$/.test(name) && !name.endsWith(".server.ts") ? [path] : [];
  });
}

function resolveLocal(from: string, spec: string): string | null {
  const base = normalize(join(dirname(from), spec));
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), base]) {
    if (existsSync(join(ROOT, candidate)) && statSync(join(ROOT, candidate)).isFile()) {
      return candidate;
    }
  }
  return null;
}

/** Every file `start` reaches through relative imports that contains database code, with its path. */
function databaseCodeReachedFrom(dirs: ReadonlyArray<string>): Array<string> {
  const via = new Map<string, string>();
  const queue = dirs.flatMap(filesUnder);
  const seen = new Set(queue);
  const found: Array<string> = [];
  while (queue.length > 0) {
    const file = queue.pop() ?? "";
    const source = readFileSync(join(ROOT, file), "utf8");
    if (DATABASE_CODE.test(source)) {
      const chain = [file];
      for (let at = via.get(file); at; at = via.get(at)) {
        chain.push(at);
      }
      found.push(chain.join(" <- "));
      continue;
    }
    for (const match of source.matchAll(IMPORT)) {
      const spec = match[1] ?? match[2] ?? "";
      const next = spec.startsWith(".") ? resolveLocal(file, spec) : null;
      if (next && !seen.has(next)) {
        seen.add(next);
        via.set(next, file);
        queue.push(next);
      }
    }
  }
  return found.map((line) => relative(".", line)).sort();
}

describe("what may load database code", () => {
  it("the CLI never does (it calls the contract; core secrets runs SQL text via void db execute)", () => {
    const reached = databaseCodeReachedFrom(["cli"]).filter(
      // The one CLI path that reaches D1 while the Worker refuses requests: SQL text, run by
      // `void db execute` (cli/core-secrets.ts), never a module of src/.
      (chain) => !chain.startsWith("cli/core-secrets"),
    );
    expect(reached).toEqual([]);
  });

  it("the contract never does", () => {
    expect(databaseCodeReachedFrom(["src/contract"])).toEqual([]);
  });

  it("pages and components never do (data comes through the contract)", () => {
    expect(databaseCodeReachedFrom(["src/pages", "src/components"])).toEqual([]);
  });
});

describe("how the Worker queries", () => {
  it("only through Void's db: no raw `.prepare(` SQL and no hand-made D1 type in src/ (plans/typed-data.md)", () => {
    const raw = filesUnder("src").filter((file) =>
      /\.prepare\(|D1DatabaseLike/.test(readFileSync(join(ROOT, file), "utf8")),
    );
    expect(raw).toEqual([]);
  });
});

/** Files `start` loads at import time (static, non-type imports) that import `@auth-schema`. */
function authSchemaLoadedBy(start: string): Array<string> {
  const STATIC = /(?:^|\n)\s*(?:import|export)\s(?!type\b)[^;]*?from\s+"([^"]+)"/g;
  const via = new Map<string, string>();
  const queue = [start];
  const seen = new Set(queue);
  const found: Array<string> = [];
  while (queue.length > 0) {
    const file = queue.pop() ?? "";
    const source = readFileSync(join(ROOT, file), "utf8");
    if (/(?:^|\n)\s*import\s(?!type\b)[^;]*?from\s+"@auth-schema"/.test(source)) {
      const chain = [file];
      for (let at = via.get(file); at; at = via.get(at)) {
        chain.push(at);
      }
      found.push(chain.join(" <- "));
      continue;
    }
    for (const match of source.matchAll(STATIC)) {
      const spec = match[1] ?? "";
      const next = spec.startsWith(".") ? resolveLocal(file, spec) : null;
      if (next && !seen.has(next)) {
        seen.add(next);
        via.set(next, file);
        queue.push(next);
      }
    }
  }
  return found.sort();
}

describe("src/auth.ts on a fresh clone", () => {
  it("never loads @auth-schema at import time: Void reads it to generate that schema (guide/auth.md, helpers load inside hooks)", () => {
    expect(authSchemaLoadedBy("src/auth.ts")).toEqual([]);
  });
});

describe("what pages take from the contract", () => {
  it("types only: a value import pulls zod, drizzle and every table into the browser bundle", () => {
    const valueImports = filesUnder("src/pages")
      .concat(filesUnder("src/components"))
      .filter((file) =>
        /^import\s+(?!type\b)[^;]*from\s+"(?:\.\.\/)+contract\//m.test(
          readFileSync(join(ROOT, file), "utf8"),
        ),
      );
    expect(valueImports).toEqual([]);
  });
});
