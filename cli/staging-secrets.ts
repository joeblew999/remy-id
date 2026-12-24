// `bun run staging:secrets` (= fnox -P staging exec -- bun cli/staging-secrets.ts): puts the staging
// Remy ID's Worker secrets on the staging Worker, from the staging fnox profile (fnox.toml), each
// piped to `void secret put` on stdin, never printed. `-- --remove` deletes them from the Worker
// again (the NodeWarden items stay: mise run vault:remove NAME --folder Projects/remy-id-staging).
//
// - BETTER_AUTH_SECRET and ADMIN_EMAILS come from NodeWarden's Projects/remy-id-staging folder.
// - TEST_SIGN_IN is "on" (fnox.toml): staging is where apps run their sign-in tests.
//
// The first `void deploy` of a new Worker makes a random BETTER_AUTH_SECRET of its own; this
// replaces it with NodeWarden's, so the signed CLI can use staging too. Signing keys are encrypted
// with that secret, so run it right after the first deploy, before anyone signs in (AGENTS.md
// "Staging: deploy there first"); after that, a re-run puts the same value back and changes nothing.
import { DEPLOY_TARGETS } from "../src/lib/deploy-targets";
import { deleteSecret, putSecret, say, stop } from "./_lib";

const STAGING = DEPLOY_TARGETS.staging;
const VAULT_FOLDER = "Projects/remy-id-staging";
const NAMES = ["BETTER_AUTH_SECRET", "ADMIN_EMAILS", "TEST_SIGN_IN"] as const;

// void.config.ts picks the Worker from REMY_ID_TARGET, which only the staging profile sets to
// staging: without it these would land on production.
if (process.env.REMY_ID_TARGET !== STAGING.name) {
  stop(
    `REMY_ID_TARGET is not "staging": run this as \`bun run staging:secrets\` (fnox -P staging), never directly.`,
  );
}

if (process.argv.includes("--remove")) {
  say(`Removing ${NAMES.join(", ")} from the staging Worker ${STAGING.worker}`);
  for (const name of NAMES) {
    deleteSecret(name);
  }
  process.exit(0);
}

const values = new Map<string, string>();
for (const name of NAMES) {
  const value = process.env[name]?.trim();
  if (!value) {
    stop(
      `${name} is missing from the staging profile. Store it: mise run vault:set ${name} --folder ${VAULT_FOLDER}`,
    );
  }
  values.set(name, value);
}
// Better Auth wants 32 characters or more (fnox.toml: "32+ random bytes").
if ((values.get("BETTER_AUTH_SECRET") ?? "").length < 32) {
  stop(`BETTER_AUTH_SECRET in ${VAULT_FOLDER} is shorter than 32 characters: store a new one.`);
}

say(`Staging Worker ${STAGING.worker} (https://${STAGING.host})`);
for (const [name, value] of values) {
  putSecret(name, value);
}
say(`\nDone. Check it: bun run smoke:staging`);
