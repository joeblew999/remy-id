import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite-plus";
import { voidPlugin } from "void";
import { voidMarkdown } from "@void/md/plugin";
import { voidReact } from "@void/react/plugin";
import { fate } from "react-fate/vite";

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
      // Compiled by Paraglide from messages/*.json (`bun run messages`).
      "src/paraglide/**",
      // Written by fate's Vite plugin from src/fate/server.ts (plans/fate-gui.md).
      "src/fate/client.generated.d.ts",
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
      "src/db/migrations/meta/**",
      // Written by Void (`void connect` / `void deploy`) in its own style; formatting them would only
      // churn generated files and fail `bun run check` whenever Void rewrites them.
      ".void-wrangler.jsonc",
      "void.lock.json",
      // Compiled by Paraglide from messages/*.json (`bun run messages`).
      "src/paraglide/**",
      // Written by fate's Vite plugin from src/fate/server.ts (plans/fate-gui.md).
      "src/fate/client.generated.d.ts",
    ],
  },
  test: { include: ["tests/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 60_000 },
  // fate's client imports a module its plugin generates; Vite must not pre-bundle void-fate for the
  // Worker, or it bundles fate's stub instead (plans/fate-gui.md).
  environments: { void_worker: { optimizeDeps: { exclude: ["void-fate"] } } },
  plugins: [
    tailwindcss(),
    voidPlugin(),
    voidReact({ react: { compiler: true } }),
    voidMarkdown(),
    // The fate GUI prototype (plans/fate-gui.md): generates src/fate/client.generated.d.ts from
    // src/fate/server.ts. A .d.ts so tsc's skipLibCheck skips it (as .ts it fails on Bun's fetch type).
    fate({
      module: "./src/fate/server",
      transport: "void",
      generatedFile: "src/fate/client.generated.d.ts",
      tsconfigFile: false,
    }),
  ],
});
