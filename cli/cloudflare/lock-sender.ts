// The sender in void.lock.json follows the target that runs. Void writes `resolved.vars.
// __VOID_EMAIL_FROM` only in its email step (`void email setup`, the email step of `void deploy`),
// and every build ships the lock's value; `email.from` in void.config.ts is read only by the dev
// server. Every other per-Worker key is named in void.config.ts, so Void rewrites it for whichever
// target runs, but the sender stayed the last target's: after a staging deploy the next production
// gate built a production lock carrying staging's sender (2026-12-24; tests/deploy-targets.test.ts
// caught it). The target runner (cli/target.ts) and the gate (`bun run check`) set it to the
// running target's sender first. Void regenerates the lock's `text` from `resolved` when they
// differ, so only `resolved` changes. The address must already be onboarded for that target:
// `bun run deploy` (--require-email) checks it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deployTarget } from "../../server/lib/setup/deploy-targets";
import type { DeployTarget } from "../../server/lib/setup/deploy-targets";

/** Sets the lock's sender to the target's; true when it changed the file. */
export function alignLockSender(root: string, target: DeployTarget): boolean {
  const path = join(root, "void.lock.json");
  if (!existsSync(path)) {
    return false;
  }
  const lock: unknown = JSON.parse(readFileSync(path, "utf8"));
  const resolved =
    typeof lock === "object" && lock !== null && "resolved" in lock ? lock.resolved : null;
  const vars =
    typeof resolved === "object" && resolved !== null && "vars" in resolved ? resolved.vars : null;
  if (typeof vars !== "object" || vars === null || !("__VOID_EMAIL_FROM" in vars)) {
    return false;
  }
  if (vars.__VOID_EMAIL_FROM === target.sender) {
    return false;
  }
  Object.assign(vars, { __VOID_EMAIL_FROM: target.sender });
  writeFileSync(path, `${JSON.stringify(lock, null, 2)}\n`);
  return true;
}

if (import.meta.main) {
  alignLockSender(join(import.meta.dir, "..", ".."), deployTarget(process.env.REMY_ID_TARGET));
}
