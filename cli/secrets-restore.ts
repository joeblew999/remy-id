// `bun run secrets:restore [-- NAME …] [--target <name>]`: puts values the Setup CLI removed from
// Sigillo back into the target's environment (plans/secrets.md). Sigillo keeps every old value in
// its event log, but no token can read one back, so a remove first keeps the value in this Mac's
// keychain (service sigillo-removed; cli/sigillo.ts). Without names it restores every value kept
// for the names fnox.toml lists. A name Sigillo already holds with another value is left alone (the
// new value may be in use). Then the item's `-- --sync` puts the values on the Worker again. Never
// prints a value.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cliTarget, cliVault, repoRoot, say, stop, targetCmd } from "./_lib";
import { macKeychain } from "./keychain";
import {
  REMOVED_SERVICE,
  SigilloError,
  removedAccount,
  restoreSecret,
  sigilloClient,
  sigilloToken,
} from "./sigillo";
import { fnoxProjectNames } from "./target-args";

async function main() {
  const target = cliTarget();
  if (cliVault().kind !== "sigillo") {
    stop(
      `${target.name}'s secrets come from NodeWarden here (Sigillo's tokens aren't in this Mac's keychain): restore removed items from NodeWarden's Trash in the web vault.`,
    );
  }
  const token = sigilloToken(macKeychain, target.secrets.project);
  if (!token) {
    stop(`Sigillo's ${target.secrets.project} token is no longer in this Mac's keychain.`);
  }
  const given = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  const names =
    given.length > 0
      ? given
      : fnoxProjectNames(readFileSync(join(repoRoot, "fnox.toml"), "utf8")).filter(
          (name) =>
            macKeychain.read(REMOVED_SERVICE, removedAccount(target.secrets, name)) !== null,
        );
  if (names.length === 0) {
    say(`--   nothing kept to put back into ${cliVault().place}`);
    return;
  }
  const client = sigilloClient(target.secrets, token);
  let failed = false;
  for (const name of names) {
    try {
      const result = await restoreSecret(client, macKeychain, name);
      if (result === "restored") {
        say(`ok   ${name} put back into ${cliVault().place}`);
      } else if (result === "same") {
        say(`ok   ${name} was already back in ${cliVault().place}`);
      } else if (result === "conflict") {
        failed = true;
        say(
          `warn ${name}: ${cliVault().place} holds another value now; left as it is (the kept copy stays in the keychain)`,
        );
      } else {
        failed = true;
        say(`warn ${name}: no removed value kept for ${target.name} on this Mac`);
      }
    } catch (error) {
      if (error instanceof SigilloError) {
        stop(error.message);
      }
      throw error;
    }
  }
  say(
    `\nNext: the item's sync puts them on the Worker again, e.g. ${targetCmd("bun run setup secrets -- --sync")}`,
  );
  process.exit(failed ? 1 : 0);
}

await main();
