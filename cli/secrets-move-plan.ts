// The move from NodeWarden to Sigillo (plans/secrets.md), without its effects: `bun run secrets:move`
// (cli/secrets-move.ts) runs under fnox, so every value the target's profile gives is already in
// its environment; this copies each into Sigillo (the target's environment of remy-id, or shared)
// and then compares the two by name and value hash. Names only in the output, never a value.
//
// Safe to run again: it writes only what Sigillo lacks. A value Sigillo holds that differs from
// NodeWarden's is kept and reported (once the Setup CLI writes to Sigillo, Sigillo's may be the
// newer one); `--overwrite` replaces it with NodeWarden's.
import type { FnoxSecret } from "./target-args";
import { valueHash } from "./sigillo";
import type { SigilloClient } from "./sigillo";

export interface SecretsComparison {
  /** In both, with the same value. */
  readonly same: Array<string>;
  readonly onlyFnox: Array<string>;
  readonly onlySigillo: Array<string>;
  /** In both, with different values. */
  readonly differ: Array<string>;
  /** In neither (an item not set up yet): not a difference. */
  readonly neither: Array<string>;
}

type Values = Readonly<Record<string, string | undefined>>;

/** The secrets fnox.toml reads from a vault for the target (not its own defaults). */
function stored(listed: ReadonlyArray<FnoxSecret>): Array<FnoxSecret> {
  return listed.filter((secret) => secret.from !== "default");
}

/** Compares fnox's values with Sigillo's, name by name, by value hash. */
export function compareSecrets(
  listed: ReadonlyArray<FnoxSecret>,
  fnox: Values,
  project: Values,
  shared: Values,
): SecretsComparison {
  const out: SecretsComparison = {
    same: [],
    onlyFnox: [],
    onlySigillo: [],
    differ: [],
    neither: [],
  };
  for (const { name, from } of stored(listed)) {
    const a = fnox[name];
    const b = (from === "project" ? project : shared)[name];
    if (a === undefined && b === undefined) {
      out.neither.push(name);
    } else if (b === undefined) {
      out.onlyFnox.push(name);
    } else if (a === undefined) {
      out.onlySigillo.push(name);
    } else if (valueHash(a) === valueHash(b)) {
      out.same.push(name);
    } else {
      out.differ.push(name);
    }
  }
  return out;
}

export interface MoveInput {
  /** fnoxTargetSecrets(fnox.toml, the target's profile). */
  readonly listed: ReadonlyArray<FnoxSecret>;
  /** What fnox gave this process. */
  readonly fnox: Values;
  /** The target's environment of remy-id, and shared. */
  readonly project: SigilloClient;
  readonly shared: SigilloClient;
  readonly say: (line: string) => void;
}

function placeName(client: SigilloClient): string {
  return `Sigillo ${client.place.project}/${client.place.environment}`;
}

/**
 * Copies what Sigillo lacks (and, with `overwrite`, what differs) from fnox into Sigillo, unless
 * `check`; then compares again and says every difference. `ok` when there is none.
 */
export async function moveSecrets(
  input: MoveInput,
  options: { check: boolean; overwrite: boolean },
): Promise<{ ok: boolean; wrote: Array<string>; comparison: SecretsComparison }> {
  const { listed, fnox, project, shared, say } = input;
  const wrote: Array<string> = [];
  if (!options.check) {
    const before = compareSecrets(listed, fnox, await project.download(), await shared.download());
    const copy = new Set([...before.onlyFnox, ...(options.overwrite ? before.differ : [])]);
    for (const client of [project, shared]) {
      const from = client === project ? "project" : "shared";
      const values: Record<string, string> = {};
      for (const secret of stored(listed)) {
        const value = fnox[secret.name];
        if (secret.from === from && copy.has(secret.name) && value !== undefined) {
          values[secret.name] = value;
        }
      }
      const names = Object.keys(values);
      await client.set(values);
      wrote.push(...names);
      say(
        names.length > 0
          ? `ok   stored in ${placeName(client)}: ${names.join(", ")}`
          : `--   ${placeName(client)}: nothing to store`,
      );
    }
  }

  const projectNow = await project.download();
  const comparison = compareSecrets(listed, fnox, projectNow, await shared.download());
  say(`\nNodeWarden (through fnox) and Sigillo, by name and value hash:`);
  if (comparison.same.length > 0) {
    say(`ok   the same in both: ${comparison.same.join(", ")}`);
  }
  if (comparison.onlyFnox.length > 0) {
    say(`DIFF only in NodeWarden: ${comparison.onlyFnox.join(", ")}`);
  }
  if (comparison.onlySigillo.length > 0) {
    say(`DIFF only in Sigillo: ${comparison.onlySigillo.join(", ")}`);
  }
  if (comparison.differ.length > 0) {
    say(
      `DIFF values differ: ${comparison.differ.join(", ")} (Sigillo's kept; --overwrite replaces them with NodeWarden's)`,
    );
  }
  if (comparison.neither.length > 0) {
    say(`--   in neither (not set up): ${comparison.neither.join(", ")}`);
  }
  const listedNames = new Set(listed.map((secret) => secret.name));
  const extra = Object.keys(projectNow).filter((name) => !listedNames.has(name));
  if (extra.length > 0) {
    say(`--   also in ${placeName(project)}, not in fnox.toml: ${extra.sort().join(", ")}`);
  }
  const ok =
    comparison.onlyFnox.length + comparison.onlySigillo.length + comparison.differ.length === 0;
  return { ok, wrote, comparison };
}
