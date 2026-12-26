// Prevents documentation drift: every `bun run <script>` and `remy-id <command>` referenced in
// README.md, SECURITY.md, and src/pages/docs/*.md must exist in package.json / COMMAND_NAMES.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { COMMAND_NAMES } from "../cli/lib/remy-id-names";

const ROOT = join(import.meta.dirname, "..");
const PackageSchema = z.object({ scripts: z.record(z.string(), z.string()) });
const scripts = new Set(
  Object.keys(
    PackageSchema.parse(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))).scripts,
  ),
);
const validRemyCommands = new Set<string>([...COMMAND_NAMES, "--help", "--version", "-h", "-v"]);

function docFiles(): Array<string> {
  const docsDir = join(ROOT, "server/pages/docs");
  const pageDocs = readdirSync(docsDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => `server/pages/docs/${f}`);
  return ["README.md", "SECURITY.md", "cli/README.md", "packages/client/README.md", ...pageDocs];
}

describe("docs sync (no stale commands or scripts)", () => {
  for (const rel of docFiles()) {
    it(`${rel} only references real package.json scripts and remy-id commands`, () => {
      const text = readFileSync(join(ROOT, rel), "utf8");

      for (const match of text.matchAll(/\bbun run ([a-z][a-z0-9:_-]*)/g)) {
        const script = match[1] ?? "";
        expect(scripts.has(script), `${rel} references missing script "bun run ${script}"`).toBe(
          true,
        );
      }

      for (const match of text.matchAll(/(?:^|[`(\s])remy-id ([a-z-][a-z0-9-]*)/gm)) {
        const cmd = match[1] ?? "";
        // Ignore prose/domain/slug references like "remy-id-client" or "remy-id is".
        if (cmd.startsWith("-") || validRemyCommands.has(cmd)) {
          continue;
        }
        // Only enforce inside backticks or shell code fences where actual CLI commands live.
        const idx = match.index ?? 0;
        const prefix = text.slice(Math.max(0, idx - 1), idx + 1);
        const insideBacktick = prefix.includes("`");
        const before = text.slice(0, idx);
        const fenceCount = (before.match(/^```/gm) ?? []).length;
        const insideFence = fenceCount % 2 === 1;
        if (insideBacktick || insideFence) {
          expect(
            validRemyCommands.has(cmd),
            `${rel} references unknown command "remy-id ${cmd}" (valid: ${COMMAND_NAMES.join(", ")})`,
          ).toBe(true);
        }
      }
    });
  }
});
