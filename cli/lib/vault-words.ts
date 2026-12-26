// How the CLIs name the secrets store a target's values are in, and where a removed value goes
// (cli/secret-store.ts): the env store (the process environment and the target's file beside the
// instance file), NodeWarden (read through fnox) or Sigillo (when this Mac's keychain holds its
// tokens; plans/secrets.md). The target runner says which one it read (REMY_ID_VAULT;
// cli/target.ts). Pure, so the plans that print these words (cli/environment-plan.ts) and their
// tests can load it.
import { ENV_STORE_DIR } from "./env-store";
import { targetCommand } from "../../server/lib/setup/deploy-targets";
import type { DeployTarget } from "../../server/lib/setup/deploy-targets";
import { REMOVED_SERVICE } from "./sigillo";
import { VAULT_ENV } from "./target-args";

export type VaultKind = "env" | "nodewarden" | "sigillo";

export interface VaultWords {
  readonly kind: VaultKind;
  /** "the environment", "NodeWarden" or "Sigillo". */
  readonly name: string;
  /** The store and the target's place in it: "Sigillo (remy-id/staging)". */
  readonly place: string;
  /** Where removed values go, and for how long. */
  readonly removedTo: string;
  /** How to get these removed values back into the store (a sentence fragment, lower case). */
  undo(names: ReadonlyArray<string>): string;
}

function list(names: ReadonlyArray<string>): string {
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The words for a store on a target. `files`: the env store's files as a person reads them here
 * (`.remy-id/staging.env`); without them, the folder's name.
 */
export function vaultWords(
  kind: VaultKind,
  target: DeployTarget,
  files?: { readonly values: string; readonly removed: string },
): VaultWords {
  const restore = (names: ReadonlyArray<string>) =>
    targetCommand(`bun run secrets:restore -- ${names.join(" ")}`, target);
  if (kind === "env") {
    const values = files?.values ?? `${ENV_STORE_DIR}/${target.name}.env`;
    const removed = files?.removed ?? `${ENV_STORE_DIR}/${target.name}.removed.env`;
    return {
      kind,
      name: "the environment",
      place: `the environment file (${values})`,
      removedTo: `${removed}, until put back`,
      undo: (names) => `put ${list(names)} back into ${values} with \`${restore(names)}\``,
    };
  }
  if (kind === "sigillo") {
    const { project, environment } = target.secrets;
    return {
      kind,
      name: "Sigillo",
      place: `Sigillo (${project}/${environment})`,
      removedTo: `this Mac's keychain (${REMOVED_SERVICE}), until put back`,
      undo: (names) => `put ${list(names)} back into Sigillo with \`${restore(names)}\``,
    };
  }
  return {
    kind,
    name: "NodeWarden",
    place: `NodeWarden (${target.vaultFolder})`,
    removedTo: "NodeWarden's Trash (restorable 30 days)",
    undo: (names) => `restore ${list(names)} from NodeWarden's Trash in the web vault`,
  };
}

/** The store the runner read: REMY_ID_VAULT=sigillo or env, else NodeWarden (as before stores). */
export function vaultKind(env: Readonly<Record<string, string | undefined>>): VaultKind {
  const value = env[VAULT_ENV];
  return value === "sigillo" ? "sigillo" : value === "env" ? "env" : "nodewarden";
}
