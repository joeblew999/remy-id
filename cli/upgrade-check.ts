// `bun run upgrade:check`: is Void or Vite+ behind, and what moves together (README, "Upgrading Void
// and Vite+"). Read-only: it asks the npm registry and GitHub, changes nothing.
//
// Pins that must move together:
// - `void`, `@void/react` and `@void/md` share one version (an older plugin breaks vite.config.ts).
// - `vite` (and its `overrides` entry) is the `@voidzero-dev/vite-plus-core` build that this
//   `vite-plus` release depends on.
import { readFileSync } from "node:fs";
import { z } from "zod";

const PackageSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});
const RegistrySchema = z.object({
  "dist-tags": z.object({ latest: z.string() }),
  versions: z.record(
    z.string(),
    z.object({ dependencies: z.record(z.string(), z.string()).optional() }),
  ),
  time: z.record(z.string(), z.string()),
});

const pkg = PackageSchema.parse(JSON.parse(readFileSync("package.json", "utf8")));
const pins = { ...pkg.dependencies, ...pkg.devDependencies };

async function registry(name: string): Promise<z.infer<typeof RegistrySchema>> {
  const res = await fetch(`https://registry.npmjs.org/${name}`);
  if (!res.ok) {
    throw new Error(`npm registry: ${name} answered ${res.status}`);
  }
  return RegistrySchema.parse(await res.json());
}

/** Released versions after `from`, up to `to`, oldest first (by publish time). */
function between(info: z.infer<typeof RegistrySchema>, from: string, to: string): Array<string> {
  const released: Array<string> = Object.entries(info.time)
    .filter(([v]) => /^\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(([v]) => v);
  const start = released.indexOf(from);
  const end = released.indexOf(to);
  return start >= 0 && end > start ? released.slice(start + 1, end + 1) : [];
}

function line(name: string, pinned: string | undefined, latest: string): boolean {
  const behind = pinned !== latest;
  // oxlint-disable-next-line no-console -- CLI output
  console.log(
    `${behind ? "!!" : "ok"}   ${name.padEnd(16)} ${pinned ?? "(none)"}${behind ? ` → ${latest}` : ""}`,
  );
  return behind;
}

const voidInfo = await registry("void");
const vitePlusInfo = await registry("vite-plus");
const voidLatest = voidInfo["dist-tags"].latest;
const vitePlusLatest = vitePlusInfo["dist-tags"].latest;
const coreLatest = vitePlusInfo.versions[vitePlusLatest]?.dependencies?.vite ?? "(unknown)";

let behind = false;
behind = line("void", pins.void, voidLatest) || behind;
behind = line("@void/react", pins["@void/react"], voidLatest) || behind;
behind = line("@void/md", pins["@void/md"], voidLatest) || behind;
behind = line("vite-plus", pins["vite-plus"], vitePlusLatest) || behind;
behind = line("vite", pins.vite, coreLatest) || behind;

const notes: Array<string> = [];
if (pins.void && pins.void !== voidLatest) {
  for (const v of between(voidInfo, pins.void, voidLatest)) {
    notes.push(`https://github.com/voidzero-dev/void/releases/tag/v${v}`);
  }
}
if (pins["vite-plus"] && pins["vite-plus"] !== vitePlusLatest) {
  for (const v of between(vitePlusInfo, pins["vite-plus"], vitePlusLatest)) {
    notes.push(`https://github.com/voidzero-dev/vite-plus/releases/tag/v${v}`);
  }
}
// oxlint-disable-next-line no-console -- CLI output
console.log(
  behind
    ? `\nRead every release's notes (breaking changes, "Upgrade Guide") before bumping:\n${notes.map((n) => `  ${n}`).join("\n")}\nThen follow README "Upgrading Void and Vite+".`
    : "\nUp to date.",
);
