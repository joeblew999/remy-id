// fnox.toml, read from the checkout at runtime when running inside a checkout. Never embedded
// into the compiled remy-id binary (external operators use the env store, not our fnox.toml).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutRoot } from "./runtime";

function loadFnoxToml(): string {
  const root = checkoutRoot();
  if (!root) {
    return "";
  }
  const path = join(root, "fnox.toml");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export const FNOX_TOML: string = loadFnoxToml();
