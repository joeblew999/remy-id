// How the CLIs name the vault a target's secrets are in, and where a removed value goes: NodeWarden
// (read through fnox) or Sigillo (when this Mac's keychain holds its tokens; plans/secrets.md). The
// target runner says which one it read (REMY_ID_VAULT; cli/target.ts). Pure, so the plans that
// print these words (cli/environment-plan.ts) and their tests can load it.
import { targetCommand } from "../src/lib/deploy-targets";
import type { DeployTarget } from "../src/lib/deploy-targets";
import { REMOVED_SERVICE } from "./sigillo";
import { VAULT_ENV } from "./target-args";

export type VaultKind = "nodewarden" | "sigillo";

export interface VaultWords {
  readonly kind: VaultKind;
  /** "NodeWarden" or "Sigillo". */
  readonly name: string;
  /** The vault and the target's place in it: "Sigillo (remy-id/staging)". */
  readonly place: string;
  /** Where removed values go, and for how long. */
  readonly removedTo: string;
  /** How to get these removed values back into the vault (a sentence fragment, lower case). */
  undo(names: ReadonlyArray<string>): string;
}

function list(names: ReadonlyArray<string>): string {
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** The words for a vault on a target. */
export function vaultWords(kind: VaultKind, target: DeployTarget): VaultWords {
  if (kind === "sigillo") {
    const { project, environment } = target.secrets;
    return {
      kind,
      name: "Sigillo",
      place: `Sigillo (${project}/${environment})`,
      removedTo: `this Mac's keychain (${REMOVED_SERVICE}), until put back`,
      undo: (names) =>
        `put ${list(names)} back into Sigillo with \`${targetCommand(`bun run secrets:restore -- ${names.join(" ")}`, target)}\``,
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

/** The vault the runner read: REMY_ID_VAULT=sigillo, else NodeWarden (as before Sigillo). */
export function vaultKind(env: Readonly<Record<string, string | undefined>>): VaultKind {
  return env[VAULT_ENV] === "sigillo" ? "sigillo" : "nodewarden";
}
