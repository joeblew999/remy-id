// `bun run secrets:restore [-- NAME …] [--target <name>]` (`remy-id setup restore-secrets`): puts
// values the Setup CLI removed back into the target's secrets store (the round-trip rule).
//
//   env      a remove kept each value in .remy-id/<target>.removed.env (cli/env-store.ts): it goes
//            back into .remy-id/<target>.env.
//   sigillo  Sigillo keeps every old value in its event log, but no token can read one back, so a
//            remove first keeps the value in this Mac's keychain (service sigillo-removed;
//            cli/sigillo.ts): it goes back into Sigillo.
//   fnox     NodeWarden keeps removed items in its Trash: restore them in its web vault.
//
// Without names it restores every value kept for the target. A name the store already holds with
// another value is left alone (the new value may be in use). Then the item's `-- --sync` puts the
// values on the Worker again. Never prints a value.
import { cliEnvFiles, cliTarget, cliVault, say, stop, targetCmd } from "./_lib";
import { envFileKeptNames, envFileRestore } from "./env-store";
import { FNOX_TOML } from "./fnox-file";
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

type Restored = "restored" | "same" | "conflict" | "none";

/** Says what happened to one name; true when it is back. */
function report(name: string, result: Restored, keptWhere: string): boolean {
  const place = cliVault().place;
  if (result === "restored") {
    say(`ok   ${name} put back into ${place}`);
    return true;
  }
  if (result === "same") {
    say(`ok   ${name} was already back in ${place}`);
    return true;
  }
  if (result === "conflict") {
    say(
      `warn ${name}: ${place} holds another value now; left as it is (the kept copy stays in ${keptWhere})`,
    );
    return false;
  }
  say(`warn ${name}: no removed value kept for ${cliTarget().name} in ${keptWhere}`);
  return false;
}

async function restoreSigillo(given: ReadonlyArray<string>): Promise<boolean> {
  const target = cliTarget();
  const token = sigilloToken(macKeychain, target.secrets.project);
  if (!token) {
    stop(`Sigillo's ${target.secrets.project} token is no longer in this Mac's keychain.`);
  }
  const names =
    given.length > 0
      ? given
      : fnoxProjectNames(FNOX_TOML).filter(
          (name) =>
            macKeychain.read(REMOVED_SERVICE, removedAccount(target.secrets, name)) !== null,
        );
  if (names.length === 0) {
    say(`--   nothing kept to put back into ${cliVault().place}`);
    return true;
  }
  const client = sigilloClient(target.secrets, token);
  let ok = true;
  for (const name of names) {
    try {
      ok = report(name, await restoreSecret(client, macKeychain, name), "the keychain") && ok;
    } catch (error) {
      if (error instanceof SigilloError) {
        stop(error.message);
      }
      throw error;
    }
  }
  return ok;
}

function restoreEnv(given: ReadonlyArray<string>): boolean {
  const files = cliEnvFiles();
  const kept = cliVault().removedTo.replace(/, until put back$/, "");
  const names = given.length > 0 ? given : envFileKeptNames(files);
  if (names.length === 0) {
    say(`--   nothing kept to put back into ${cliVault().place}`);
    return true;
  }
  let ok = true;
  for (const name of names) {
    ok = report(name, envFileRestore(files, name), kept) && ok;
  }
  return ok;
}

async function main() {
  const target = cliTarget();
  const kind = cliVault().kind;
  if (kind === "nodewarden") {
    stop(
      `${target.name}'s secrets come from NodeWarden here (fnox): restore removed items from NodeWarden's Trash in the web vault.`,
    );
  }
  const given = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  const ok = kind === "env" ? restoreEnv(given) : await restoreSigillo(given);
  say(
    `\nNext: the item's sync puts them on the Worker again, e.g. ${targetCmd("bun run setup secrets -- --sync")}`,
  );
  process.exit(ok ? 0 : 1);
}

await main();
