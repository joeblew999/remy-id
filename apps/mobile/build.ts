/**
 * Builds the Capacitor WebView bundle (`dist/main.js`, `dist/main.css`, `dist/index.html`).
 *
 * Pins `react`, `react-dom`, and `lucide-react` to `apps/mobile/node_modules` so shared components
 * in `../ui` never pull a second copy of React from the repo root.
 */
import { cpSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fail, say } from "./local";

const ROOT = import.meta.dir;
const REMY_ID_ORIGIN = Bun.env.REMY_ID_ORIGIN || "https://remy-id.ubuntusoftware.net";
const PROTECTED_API_ORIGIN =
  Bun.env.PROTECTED_API_ORIGIN || "https://remy-id-worker.gedw99.workers.dev";

rmSync(resolve(ROOT, "dist"), { recursive: true, force: true });

const PINNED = /^(react|react-dom|lucide-react|@joeblew999\/remy-id-client)(\/.*)?$/;

const result = await Bun.build({
  entrypoints: [resolve(ROOT, "ui/main.tsx")],
  outdir: resolve(ROOT, "dist"),
  target: "browser",
  minify: true,
  define: {
    REMY_ID_ORIGIN: JSON.stringify(REMY_ID_ORIGIN),
    PROTECTED_API_ORIGIN: JSON.stringify(PROTECTED_API_ORIGIN),
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
  plugins: [
    {
      name: "dedupe-react",
      setup(build) {
        build.onResolve({ filter: PINNED }, (args) => ({
          path: Bun.resolveSync(args.path, ROOT),
        }));
      },
    },
  ],
});

if (!result.success) {
  fail(result.logs.map((l) => l.message).join("\n"));
}

cpSync(resolve(ROOT, "ui/index.html"), resolve(ROOT, "dist/index.html"));
for (const output of result.outputs) {
  const kb = (output.size / 1024).toFixed(1);
  say(`  ${output.path.replace(`${ROOT}/`, "")}  ${kb} KB`);
}
