// Where Remy ID runs: production, or staging, a second Remy ID to prove a change on first
// (AGENTS.md "Staging: deploy there first"). Imported by void.config.ts (a relative import, as Void
// asks), the Worker (src/lib/setup-spec.ts), the tests and the CLIs: plain data, no imports.
//
// Void deploys one Worker per project config and has no named environments on direct Cloudflare
// (node_modules/void/docs/reference/cli/deploy.md), and it doesn't tell void.config.ts where it is
// deploying, so the config reads a variable of our own (reference/cloudflare-platform-support.md,
// "Deploying to Both"): REMY_ID_TARGET. Every target-aware package.json script goes through the
// target runner (cli/target.ts): `bun run <script> -- --target staging` picks staging, nothing
// picks production. The runner hands the command to the target's fnox profile (fnox.toml), which
// sets REMY_ID_TARGET together with that target's own secrets, so a target and the other target's
// secrets never meet.
//
// Every fact about a target follows from its name, by one convention (deriveTarget below): adding
// an environment is choosing a name (and giving it a fnox profile). Nothing about a target is
// written by hand; tests/deploy-targets.test.ts pins production's derived names to the live ones.
//
//   Worker        remy-id for production, remy-id-<name> otherwise
//   address       <worker>.ubuntusoftware.net (its custom domain, sign-in site and mail subdomain)
//   names         D1 <worker>-db, KV <worker>-kv, queues <worker>-<queue>, dataset remy_id_auth[_<name>]
//   email sender  remy-id <remy-id@<address>>
//   vault folder  Projects/<worker> (fnox profile: default for production, else the name)
//   Sigillo       project remy-id, environment <name> (plans/secrets.md; SECRETS_ORIGIN below)
//   rate limits   namespace ids offset by 1000 × the target's position
//
// The D1 and KV ids are Cloudflare's, not ours: the Setup CLI looks them up by name before each
// deploy and records them in src/lib/cloudflare-ids.ts, which void.config.ts reads (that file says
// why every command needs them). What can't be derived stays in the vault: provider credentials
// (made by the setup steps) and the staff list (ADMIN_EMAILS).

export const DEPLOY_TARGET_NAMES = ["production", "staging"] as const;
export type DeployTargetName = (typeof DEPLOY_TARGET_NAMES)[number];

/** The service: production's Worker, and the prefix of every other target's. */
export const REMY_ID_SERVICE = "remy-id";
/** The zone every target's address lives in. */
export const REMY_ID_DOMAIN = "ubuntusoftware.net";
/** The queues (src/queues/*.ts; tests/deploy-targets.test.ts fails on drift). */
export const REMY_ID_QUEUES = ["notices", "provider-revocations", "sign-in-codes"] as const;
/** The Analytics Engine dataset (void.config.ts); other targets add `_<name>`. */
export const REMY_ID_DATASET = "remy_id_auth";
/** Rate-limit namespace ids are offset by this much per position in DEPLOY_TARGET_NAMES. */
export const RATE_LIMIT_NAMESPACE_STEP = 1000;
/**
 * Sigillo, the secrets store that replaces NodeWarden (plans/secrets.md), self-hosted on the same
 * account. The target runner reads from it when this Mac's keychain holds its tokens (cli/target.ts).
 */
export const SECRETS_ORIGIN = `https://secrets.${REMY_ID_DOMAIN}`;
/** Where in Sigillo a set of secrets lives: a project (one per repo) and one of its environments. */
export interface SecretsPlace {
  readonly project: string;
  readonly environment: string;
}
/** What several repos share (fnox.toml's `shared` provider, NodeWarden's Shared folder). */
export const SHARED_SECRETS: SecretsPlace = { project: "shared", environment: "production" };

export interface DeployTarget {
  readonly name: DeployTargetName;
  /**
   * The Worker's name on Cloudflare. Also the name of what Remy ID creates at a provider for this
   * target (its Turnstile widget, its Google OAuth client), so removing one target's never touches
   * the other's.
   */
  readonly worker: string;
  /** Its address: the custom domain `void deploy` attaches, and the email sending subdomain. */
  readonly host: string;
  /** Its D1 database's name (the id is looked up by this name: src/lib/cloudflare-ids.ts). */
  readonly database: { readonly name: string };
  /** Its KV namespace's title (Void's `<worker>-kv`). */
  readonly kvTitle: string;
  /** Its queues' names on Cloudflare (Void's `<worker>-<queue>`). */
  readonly queues: ReadonlyArray<string>;
  /**
   * Added to each rate-limit `namespace_id`: the namespaces belong to the Cloudflare account, so
   * two Workers with the same ids would share counts (staging's tests would use up production's).
   */
  readonly rateLimitNamespaceOffset: number;
  /** Appended to each Analytics Engine dataset's name, so staging's counts stay out of production's. */
  readonly datasetSuffix: string;
  /**
   * `email.from` (AGENTS.md: the service name on Remy ID's own sending subdomain). A new domain
   * must be onboarded for Cloudflare Email Sending and read ready in `email:status` before the
   * target deploys with it: until then `void deploy --require-email` uploads nothing.
   */
  readonly sender: string;
  /** Its NodeWarden folder: the fnox profile reads the `project` secrets from here (fnox.toml). */
  readonly vaultFolder: string;
  /** The fnox profile the target runner (cli/target.ts) runs its commands under. */
  readonly fnoxProfile: string;
  /** Its own secrets in Sigillo: project remy-id, the environment named after the target. */
  readonly secrets: SecretsPlace;
}

/** The account's workers.dev subdomain: each Worker also answers at `<worker>.<this>.workers.dev`. */
export const WORKERS_DEV_SUBDOMAIN = "gedw99";
/** The one way to pick a target: `bun run <script> -- --target staging` (cli/target.ts). */
export const TARGET_FLAG = "--target";

/** A target's every fact, from its name (the convention above). */
export function deriveTarget(name: DeployTargetName): DeployTarget {
  const production = name === "production";
  const worker = production ? REMY_ID_SERVICE : `${REMY_ID_SERVICE}-${name}`;
  const host = `${worker}.${REMY_ID_DOMAIN}`;
  return {
    name,
    worker,
    host,
    database: { name: `${worker}-db` },
    kvTitle: `${worker}-kv`,
    queues: REMY_ID_QUEUES.map((queue) => `${worker}-${queue}`),
    rateLimitNamespaceOffset: DEPLOY_TARGET_NAMES.indexOf(name) * RATE_LIMIT_NAMESPACE_STEP,
    datasetSuffix: production ? "" : `_${name.replaceAll("-", "_")}`,
    sender: `${REMY_ID_SERVICE} <${REMY_ID_SERVICE}@${host}>`,
    vaultFolder: `Projects/${worker}`,
    fnoxProfile: production ? "default" : name,
    secrets: { project: REMY_ID_SERVICE, environment: name },
  };
}

export const DEPLOY_TARGETS: Readonly<Record<DeployTargetName, DeployTarget>> = {
  production: deriveTarget("production"),
  staging: deriveTarget("staging"),
};

/** True for a known target's name. */
export function isDeployTargetName(value: string): value is DeployTargetName {
  return (DEPLOY_TARGET_NAMES as ReadonlyArray<string>).includes(value);
}

/** The target REMY_ID_TARGET names: unset means production; anything unknown stops the command. */
export function deployTarget(value: string | undefined): DeployTarget {
  const name = value?.trim() || "production";
  if (isDeployTargetName(name)) {
    return DEPLOY_TARGETS[name];
  }
  throw new Error(
    `REMY_ID_TARGET must be one of ${DEPLOY_TARGET_NAMES.join(", ")}, not ${JSON.stringify(value)} (fnox.toml sets it)`,
  );
}

/** The target's workers.dev host (`void.config.ts` keeps `workers_dev` on for both). */
export function workersDevHost(target: DeployTarget): string {
  return `${target.worker}.${WORKERS_DEV_SUBDOMAIN}.workers.dev`;
}

/** Its two origins: the custom domain first (the canonical one), then workers.dev. */
export function targetOrigins(target: DeployTarget): readonly [string, string] {
  return [`https://${target.host}`, `https://${workersDevHost(target)}`];
}

/**
 * The target a deployed Worker answers for, from a request's URL (or origin): its custom domain,
 * its workers.dev host, or one of its preview URLs (`<version>-<worker>.<subdomain>.workers.dev`).
 * Cloudflare only hands a Worker requests for its own hosts, so this is the target it was built
 * for. Anything else (a local dev server, a test's host) is production, as before targets existed.
 */
export function deployTargetForUrl(url: string | undefined): DeployTarget {
  const host = url && URL.canParse(url) ? new URL(url).hostname.toLowerCase() : "";
  for (const target of Object.values(DEPLOY_TARGETS)) {
    const workersDev = workersDevHost(target);
    if (host === target.host || host === workersDev || host.endsWith(`-${workersDev}`)) {
      return target;
    }
  }
  return DEPLOY_TARGETS.production;
}

/**
 * A `bun run` command as a person types it for this target: production's as written (it is the
 * default), another target's with `--target <name>` after the `--` (`bun run setup google -- --wizard
 * --target staging`). Commands the Worker and the CLIs show come through here.
 */
export function targetCommand(command: string, target: DeployTarget): string {
  if (target.name === "production" || !command.startsWith("bun run ")) {
    return command;
  }
  const flag = `${TARGET_FLAG} ${target.name}`;
  return command.includes(" -- ") ? `${command} ${flag}` : `${command} -- ${flag}`;
}

/** The D1 and KV ids Cloudflare gave a target's names (src/lib/cloudflare-ids.ts). */
export interface CloudflareIds {
  readonly database?: string;
  readonly kv?: string;
}

/**
 * The `cloudflare` keys of void.config.ts that belong to one Worker, with the ids its names
 * resolve to. Without an id `void deploy` adopts the resource of that name or creates it.
 */
export function cloudflareTargetConfig(target: DeployTarget, ids: CloudflareIds = {}) {
  return {
    name: target.worker,
    routes: [{ pattern: target.host, custom_domain: true }],
    d1_databases: [
      {
        binding: "DB",
        database_name: target.database.name,
        ...(ids.database ? { database_id: ids.database } : null),
        migrations_dir: "./src/db/migrations",
      },
    ],
    kv_namespaces: [{ binding: "KV", ...(ids.kv ? { id: ids.kv } : null) }],
  };
}

/** An Analytics Engine dataset's name for the target (production's as written). */
export function targetDataset(target: DeployTarget, dataset: string): string {
  return `${dataset}${target.datasetSuffix}`;
}

/** The rate limits with the target's own namespace ids (production's as written). */
export function targetRateLimits<T extends { readonly namespace_id: string }>(
  target: DeployTarget,
  limits: ReadonlyArray<T>,
): Array<T> {
  const offset = target.rateLimitNamespaceOffset;
  return limits.map((limit) =>
    offset === 0 ? limit : { ...limit, namespace_id: String(Number(limit.namespace_id) + offset) },
  );
}
