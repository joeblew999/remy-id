// `bun run secrets:move [-- --check] [-- --overwrite] [--target <name>]`: copies the target's
// secrets from NodeWarden into Sigillo (plans/secrets.md), then compares the two by name and value
// hash and reports every difference (exit 1 when there is one). `--check` only compares.
// The runner reads fnox for it even when Sigillo's tokens are in the keychain (`--fnox` in
// package.json), so every value the target's profile gives is in this process's environment; the
// tokens (service sigillo-token, accounts remy-id and shared) are what it writes with. The rules
// are cli/secrets-move-plan.ts. Never prints a value.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SHARED_SECRETS } from "../src/lib/deploy-targets";
import { cliTarget, repoRoot, say, stop } from "./_lib";
import { macKeychain } from "./keychain";
import { moveSecrets } from "./secrets-move-plan";
import { SigilloError, sigilloClient, sigilloToken, tokenHint } from "./sigillo";
import { fnoxTargetSecrets } from "./target-args";
import { vaultKind } from "./vault-words";

async function main() {
  const args = new Set(process.argv.slice(2));
  const check = args.has("--check");
  const overwrite = args.has("--overwrite");
  if (vaultKind(process.env) !== "nodewarden" || !process.env.REMY_ID_TARGET) {
    stop("Run this as `bun run secrets:move`: the target runner reads fnox for it.");
  }
  const target = cliTarget();
  const project = sigilloToken(macKeychain, target.secrets.project);
  const shared = sigilloToken(macKeychain, SHARED_SECRETS.project);
  if (!project || !shared) {
    const missing = [
      ...(project ? [] : [target.secrets.project]),
      ...(shared ? [] : [SHARED_SECRETS.project]),
    ];
    stop(
      `Sigillo's ${missing.join(" and ")} ${missing.length === 1 ? "token is" : "tokens are"} not in this Mac's keychain. Make each on its project's Tokens page, then store it with:\n${missing.map((name) => `  ${tokenHint(name)}`).join("\n")}`,
    );
  }
  const listed = fnoxTargetSecrets(
    readFileSync(join(repoRoot, "fnox.toml"), "utf8"),
    target.fnoxProfile,
  );
  say(
    `\n${check ? "Compare" : "Move"} ${target.name}'s secrets: NodeWarden (${target.vaultFolder}, Shared) → Sigillo (${target.secrets.project}/${target.secrets.environment}, ${SHARED_SECRETS.project}/${SHARED_SECRETS.environment})`,
  );
  try {
    const result = await moveSecrets(
      {
        listed,
        fnox: process.env,
        project: sigilloClient(target.secrets, project),
        shared: sigilloClient(SHARED_SECRETS, shared),
        say,
      },
      { check, overwrite },
    );
    say(
      result.ok
        ? `\nok   Sigillo holds every value NodeWarden gives ${target.name}.`
        : "\nFAIL the two differ (above): run it again, or fix the names listed by hand.",
    );
    process.exit(result.ok ? 0 : 1);
  } catch (error) {
    if (error instanceof SigilloError) {
      stop(error.message);
    }
    throw error;
  }
}

await main();
