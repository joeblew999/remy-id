// Remy ID at 1,000,000 people, measured on a local D1:
//
//   bun run scale:seed      [--dir <path>] [--users 1000000]   fill a throwaway local D1
//   bun run scale:measure   [--dir <path>] [--indexes] [--json <file>]
//                           EXPLAIN QUERY PLAN and time every hot query: Better Auth's sign-in, session,
//                           OAuth (authorize, token, userinfo, consent) and the oRPC procedures behind
//                           /admin and /account, each run for real against the seeded rows
//   bun run scale:indexes   [--dir <path>]   add the proposed indexes to the scale database only
//   bun run scale:clean     [--dir <path>]   delete the scale database
//
// The database lives in --dir (default: <tmp>/remy-id-scale), never in .void/ (the dev database
// people use) and never remote: nothing here talks to Cloudflare. The harness itself is test code
// (tests/scale/), loaded by path like tests/auth-harness.ts loads src/auth.ts, because it runs Void's
// test env and the real Better Auth config.
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const HARNESS = "../tests/scale/harness.ts";

interface Harness {
  run(
    command: string,
    options: { dir: string; users: number; indexes: boolean; json: string | null },
  ): Promise<void>;
  assertThrowawayDir(dir: string): string;
}

function isHarness(value: unknown): value is Harness {
  return (
    typeof value === "object" &&
    value !== null &&
    "run" in value &&
    typeof value.run === "function" &&
    "assertThrowawayDir" in value &&
    typeof value.assertThrowawayDir === "function"
  );
}

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    dir: { type: "string", default: join(tmpdir(), "remy-id-scale") },
    users: { type: "string", default: "1000000" },
    indexes: { type: "boolean", default: false },
    json: { type: "string" },
  },
});

const command = positionals[0] ?? "";
if (!["seed", "measure", "indexes", "clean"].includes(command)) {
  // oxlint-disable-next-line no-console -- CLI output
  console.error("usage: bun cli/scale.ts seed|measure|indexes|clean [--dir <path>] [--users N]");
  process.exit(2);
}

const harness: unknown = await import(/* @vite-ignore */ HARNESS);
if (!isHarness(harness)) {
  throw new Error("tests/scale/harness.ts exports no run()");
}
const dir = harness.assertThrowawayDir(values.dir);
if (command === "clean") {
  rmSync(dir, { recursive: true, force: true });
  // oxlint-disable-next-line no-console -- CLI output
  console.log(`Deleted ${dir}`);
} else {
  const users = Number(values.users);
  if (!Number.isInteger(users) || users < 1000) {
    throw new Error("--users must be a whole number of at least 1000");
  }
  await harness.run(command, { dir, users, indexes: values.indexes, json: values.json ?? null });
}
