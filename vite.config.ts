import { existsSync } from "node:fs";
import { join } from "node:path";
import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite-plus";
import { voidPlugin } from "void";
import { voidMarkdown } from "@void/md/plugin";
import { voidReact } from "@void/react/plugin";
import { buildStamp, stampDefines } from "./cli/cloudflare/build-stamp";
import { docsTextPlugin } from "./cli/setup/docs-text";

export default defineConfig({
  // The version and commit /health and the MCP server report (src/lib/version.ts).
  define: stampDefines(buildStamp(import.meta.dirname)),
  lint: {
    options: { typeAware: true, typeCheck: true },
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [
      ...cloudflare.ignorePatterns,
      "**/dist/**",
      "**/.void/**",
      "**/.wrangler/**",
      "**/.cloudflare/**",
      // Agents' git worktrees (Claude Code), each a whole checkout with its own gate.
      ".claude/worktrees/**",
      // Compiled by Paraglide from messages/*.json (`bun run messages`).
      "src/paraglide/**",
      // Their packages are their own (`bun run client:check` installs them, then lints these):
      // without them every Capacitor type is unknown here.
      ...["clients/js", "clients/examples/capacitor-signin"].flatMap((dir) =>
        existsSync(join(import.meta.dirname, dir, "node_modules")) ? [] : [`${dir}/**`],
      ),
    ],
    overrides: [
      {
        files: ["tests/**"],
        rules: { "no-console": "off" },
      },
    ],
  },
  fmt: {
    ignorePatterns: [
      ".claude/worktrees/**",
      "src/db/migrations/meta/**",
      // Written by Void (`void connect` / `void deploy`) in its own style; formatting them would only
      // churn generated files and fail `bun run check` whenever Void rewrites them.
      ".void-wrangler.jsonc",
      "void.lock.json",
      // Compiled by Paraglide from messages/*.json (`bun run messages`).
      "src/paraglide/**",
    ],
  },
  test: { include: ["tests/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 60_000 },
  plugins: [
    tailwindcss(),
    voidPlugin(),
    voidReact({ react: { compiler: true } }),
    voidMarkdown(),
    // /docs/<page>.md and /llms-full.txt, made from the docs pages at build time (cli/docs-text.ts).
    docsTextPlugin(`${import.meta.dirname}/src/pages/docs`),
  ],
});
