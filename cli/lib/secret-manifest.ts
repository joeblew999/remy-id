// Single source of truth for the secrets and profile values Remy ID's CLI manages per target.
// Used by the target runner (Sigillo, env, fnox), deploy, remove-all, secrets-restore, and
// setup-selftest — both inside a checkout and in the standalone `remy-id` binary (where fnox.toml
// is not embedded). `tests/sigillo.test.ts` verifies `fnox.toml` stays aligned with this list.
import type { DeployTarget } from "../../server/lib/setup/deploy-targets";
import type { FnoxSecret } from "./target-args";

/** Base secret definitions shared across every target (sorted by name). */
const BASE_SECRETS: ReadonlyArray<FnoxSecret> = [
  { name: "ADMIN_EMAILS", from: "project", ifMissing: "warn" },
  { name: "APPLE_CLIENT_ID", from: "project", ifMissing: "ignore" },
  { name: "APPLE_KEY_ID", from: "project", ifMissing: "ignore" },
  { name: "APPLE_PRIVATE_KEY", from: "project", ifMissing: "ignore" },
  { name: "APPLE_TEAM_ID", from: "project", ifMissing: "ignore" },
  { name: "BETTER_AUTH_SECRET", from: "project", ifMissing: "warn" },
  { name: "CF_ACCESS_CLIENT_ID", from: "project", ifMissing: "ignore" },
  { name: "CF_ACCESS_CLIENT_SECRET", from: "project", ifMissing: "ignore" },
  { name: "CLOUDFLARE_ACCOUNT_ID", from: "shared", ifMissing: "error" },
  { name: "CLOUDFLARE_API_TOKEN", from: "shared", ifMissing: "error" },
  { name: "CLOUDFLARE_OBSERVABILITY_TOKEN", from: "shared", ifMissing: "ignore" },
  { name: "GOOGLE_CLIENT_ID", from: "project", ifMissing: "ignore" },
  { name: "GOOGLE_CLIENT_SECRET", from: "project", ifMissing: "ignore" },
  { name: "MCP_CLIENT_ID", from: "project", ifMissing: "ignore" },
  { name: "MCP_CLIENT_SECRET", from: "project", ifMissing: "ignore" },
  { name: "TURNSTILE_SECRET_KEY", from: "project", ifMissing: "ignore" },
  { name: "TURNSTILE_SITE_KEY", from: "project", ifMissing: "ignore" },
];

/**
 * Secrets that live on the Cloudflare Worker (pushed automatically by `deploy` when present in the
 * secrets store and missing from the Worker).
 */
export const WORKER_SECRET_NAMES: ReadonlyArray<string> = [
  "BETTER_AUTH_SECRET",
  "ADMIN_EMAILS",
  "TEST_SIGN_IN",
  "TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET_KEY",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "APPLE_CLIENT_ID",
  "APPLE_TEAM_ID",
  "APPLE_KEY_ID",
  "APPLE_PRIVATE_KEY",
];

/** Every secret and target-default name for a given target, sorted by name. */
export function targetSecretSpecs(target: DeployTarget): Array<FnoxSecret> {
  const list: Array<FnoxSecret> = [
    ...BASE_SECRETS,
    { name: "REMY_ID_TARGET", from: "default", value: target.name, ifMissing: "error" },
  ];
  if (!target.protected) {
    list.push({ name: "TEST_SIGN_IN", from: "default", value: "on", ifMissing: "error" });
  }
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

/** Every name managed by the runner (never inherited from the caller's shell). */
export const MANAGED_SECRET_NAMES: ReadonlyArray<string> = [
  ...new Set([...BASE_SECRETS.map((s) => s.name), "REMY_ID_TARGET", "TEST_SIGN_IN"]),
].sort();

/** The secret names that belong to a target's own project environment (`from === "project"`). */
export const PROJECT_SECRET_NAMES: ReadonlyArray<string> = BASE_SECRETS.flatMap((s) =>
  s.from === "project" ? [s.name] : [],
).sort();
