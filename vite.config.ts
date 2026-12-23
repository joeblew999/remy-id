import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite-plus";
import { voidPlugin } from "void";
import { voidMarkdown } from "@void/md/plugin";
import { voidReact } from "@void/react/plugin";

export default defineConfig({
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
    ],
    overrides: [
      {
        files: ["tests/**"],
        rules: { "no-console": "off" },
      },
    ],
  },
  fmt: {
    ignorePatterns: ["src/db/migrations/meta/**"],
  },
  test: { include: ["tests/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 60_000 },
  plugins: [tailwindcss(), voidPlugin(), voidReact({ react: { compiler: true } }), voidMarkdown()],
});
