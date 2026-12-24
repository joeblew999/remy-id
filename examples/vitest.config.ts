// `bun run examples:check` only (examples/check.test.ts): outside the gate's tests/**/*.test.ts,
// because it installs the examples' own dependencies from the network.
import { join } from "node:path";
import { defineConfig } from "vite-plus";

export default defineConfig({
  root: join(import.meta.dirname, ".."),
  test: {
    include: ["examples/check.test.ts"],
    testTimeout: 180_000,
    hookTimeout: 300_000,
  },
});
