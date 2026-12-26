import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { compile as compileParaglide } from "@inlang/paraglide-js";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite-plus";
import { voidPlugin } from "void";
import { voidMarkdown } from "@void/md/plugin";
import { voidReact } from "@void/react/plugin";
import { buildStamp, stampDefines } from "./cli/cloudflare/build-stamp";
import { docsTextPlugin } from "./cli/setup/docs-text";

/** Compiles `messages/*.json` into `src/paraglide/` automatically whenever missing or stale. */
function paraglideAutoCompile(root: string) {
  let compiled = false;
  async function ensureFresh() {
    if (compiled) {
      return;
    }
    compiled = true;
    const outFile = join(root, "server/paraglide/messages.d.ts");
    const messagesDir = join(root, "messages");
    if (existsSync(outFile) && existsSync(messagesDir)) {
      const outMtime = statSync(outFile).mtimeMs;
      const latestMsg = Math.max(
        ...readdirSync(messagesDir).map((f) => statSync(join(messagesDir, f)).mtimeMs),
      );
      if (outMtime >= latestMsg) {
        return;
      }
    }
    await compileParaglide({
      project: join(root, "project.inlang"),
      outdir: join(root, "server/paraglide"),
      strategy: ["baseLocale"],
      messageModuleSize: 50,
      emitTsDeclarations: true,
    });
  }
  return {
    name: "remy-id:paraglide-auto-compile",
    enforce: "pre" as const,
    async config() {
      await ensureFresh();
    },
  };
}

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
      "server/paraglide/**",
      // Their packages are their own (`bun run client:check` installs them, then lints these):
      // without them every Capacitor type is unknown here.
      ...["packages/client", "apps/mobile", "apps/worker"].flatMap((dir) =>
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
      "server/db/migrations/meta/**",
      // Written by Void (`void connect` / `void deploy`) in its own style; formatting them would only
      // churn generated files and fail `bun run check` whenever Void rewrites them.
      ".void-wrangler.jsonc",
      "void.lock.json",
      // Compiled by Paraglide from messages/*.json (`bun run messages`).
      "server/paraglide/**",
    ],
  },
  test: { include: ["tests/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 60_000 },
  plugins: [
    paraglideAutoCompile(import.meta.dirname),
    tailwindcss(),
    voidPlugin(),
    voidReact({ react: { compiler: true } }),
    voidMarkdown(),
    // /docs/<page>.md and /llms-full.txt, made from the docs pages at build time (cli/docs-text.ts).
    docsTextPlugin(`${import.meta.dirname}/server/pages/docs`),
  ],
});
