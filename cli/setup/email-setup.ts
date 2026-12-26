// `bun run email:setup` (and the walk's email step): `void email setup --platform cloudflare` for the
// target, keeping void.lock.json whole. Void writes the sender into the lock's vars without the rest
// of the target, so on staging it left a production lock carrying staging's sender (the first real
// from-nothing walk, 2026-12-24; tests/deploy-targets.test.ts caught it). The next deploy writes
// the target's sender into the lock anyway, so for any target but the default one (whose state the
// lock is committed in) the lock goes back exactly as it was.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliTarget, requireCheckout, say } from "../lib/_lib";

const target = cliTarget();
const root = requireCheckout("Setting up the email sending subdomain (`void email setup`)");
const lockPath = join(root, "void.lock.json");
const before = target.isDefault ? null : readFileSync(lockPath, "utf8");
const run = Bun.spawnSync(["bunx", "void", "email", "setup", "--platform", "cloudflare"], {
  cwd: root,
  stdio: ["inherit", "inherit", "inherit"],
});
if (before !== null && readFileSync(lockPath, "utf8") !== before) {
  writeFileSync(lockPath, before);
  say(`     void.lock.json kept as it was (${target.name}'s deploy records its own sender).`);
}
process.exit(run.exitCode ?? 1);
