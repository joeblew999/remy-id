// Where Remy ID runs: the instance's environments (remy-id.instance.json, src/lib/instance.ts),
// each a target. Ours are production and staging, a second Remy ID to prove a change on first
// (AGENTS.md "Staging: deploy there first"); another instance names its own. Imported by
// void.config.ts (a relative import, as Void asks), the Worker (src/lib/setup-spec.ts), the tests
// and the CLIs. It names no environment, domain or id itself: those are the instance's.
//
// Void deploys one Worker per project config and has no named environments on direct Cloudflare
// (node_modules/void/docs/reference/cli/deploy.md), and it doesn't tell void.config.ts where it is
// deploying, so the config reads a variable of our own (reference/cloudflare-platform-support.md,
// "Deploying to Both"): REMY_ID_TARGET. Every target-aware package.json script goes through the
// target runner (cli/target.ts): `bun run <script> -- --target <name>` picks that environment,
// nothing picks the default one (the instance's first). The runner hands the command to the
// target's fnox profile (fnox.toml), which sets REMY_ID_TARGET together with that target's own
// secrets, so a target and another target's secrets never meet. void.config.ts hands the same
// name to the Worker as a var (WORKER_TARGET_VAR), so the Worker knows which target it is.
//
// Every fact about a target follows from the instance and the target's name, by one convention
// (deriveTarget below): adding an environment is adding a name to the instance (and giving it a
// fnox profile). Nothing about a target is written by hand; tests/instance.test.ts pins our
// instance's derived names to the live ones.
//
//   Worker        <service> for the default environment, <service>-<name> otherwise
//   address       <worker>.<domain> (its custom domain, sign-in site and mail subdomain)
//   workers.dev   <worker>.<workersDevSubdomain>.workers.dev, when the instance names it
//   names         D1 <worker>-db, KV <worker>-kv, queues <worker>-<queue>,
//                 dataset <service_>_auth[_<name>]
//   email sender  <senderName> <<service>@<address>>
//   vault folder  Projects/<worker> (fnox profile: default for the default environment, else the name)
//   Sigillo       project <service>, environment <name> (plans/secrets.md; the instance's secretsOrigin)
//   rate limits   namespace ids offset by 1000 × the environment's position
//
// The D1 and KV ids are Cloudflare's, not ours: the Setup CLI looks them up by name before each
// deploy and records them in the instance's state (src/lib/instance-state.ts), which void.config.ts
// reads (that file says why every command needs them). What can't be derived stays in the vault:
// provider credentials (made by the setup steps) and the staff list (ADMIN_EMAILS).
import { INSTANCE } from "./instance";
import type { Instance } from "./instance";
import type { CloudflareIds } from "./instance-state";

/** An environment's name (the instance lists them). */
export type DeployTargetName = string;

/** The queues (src/queues/*.ts; tests/deploy-targets.test.ts fails on drift). */
export const REMY_ID_QUEUES = ["notices", "provider-revocations", "sign-in-codes"] as const;
/** Rate-limit namespace ids are offset by this much per position in the instance's environments. */
export const RATE_LIMIT_NAMESPACE_STEP = 1000;
/**
 * Sigillo, the secrets store that replaces NodeWarden (plans/secrets.md), when the instance names
 * one. The target runner reads from it when this Mac's keychain holds its tokens (cli/target.ts).
 */
export const SECRETS_ORIGIN: string | null = INSTANCE.secretsOrigin;
/** Where in Sigillo a set of secrets lives: a project (one per repo) and one of its environments. */
export interface SecretsPlace {
  readonly project: string;
  readonly environment: string;
}
/** What several repos share (fnox.toml's `shared` provider, NodeWarden's Shared folder). */
export const SHARED_SECRETS: SecretsPlace = { project: "shared", environment: "production" };
/**
 * The Worker var naming the target it was deployed as (void.config.ts sets it). The Worker reads it
 * for a request to a host it doesn't recognise as one of the instance's (deployTargetForUrl).
 */
export const WORKER_TARGET_VAR = "REMY_ID_TARGET";
/**
 * The Worker var carrying its instance (remy-id.instance.json as JSON). A Worker deployed from a
 * release bundle (`remy-id self-host`, cli/bundle.ts) has a placeholder instance compiled in and
 * reads its operator's from this var (src/lib/worker-site.ts workerInstance); a Worker built from
 * a checkout (`bun run deploy`) has its instance compiled in and no var.
 */
export const WORKER_INSTANCE_VAR = "REMY_ID_INSTANCE_JSON";

export interface DeployTarget {
  readonly name: DeployTargetName;
  /** The instance's first environment: what runs without `--target`; its Worker is the service's. */
  readonly isDefault: boolean;
  /**
   * Never removed by a script, and never created again over data it had (remy-id.instance.json;
   * cli/environment.ts resolveStorage, cli/environment-plan.ts removeAll).
   */
  readonly protected: boolean;
  /**
   * The Worker's name on Cloudflare. Also the name of what Remy ID creates at a provider for this
   * target (its Turnstile widget, its Google OAuth client), so removing one target's never touches
   * another's.
   */
  readonly worker: string;
  /** Its address: the custom domain `void deploy` attaches, and the email sending subdomain. */
  readonly host: string;
  /** The Cloudflare zone its address is in (where its email sending subdomain is onboarded). */
  readonly zone: string;
  /** Its workers.dev host, when the instance names its workers.dev subdomain. */
  readonly workersDev: string | null;
  /** Its D1 database's name (the id is looked up by this name: src/lib/instance-state.ts). */
  readonly database: { readonly name: string };
  /** Its KV namespace's title (Void's `<worker>-kv`). */
  readonly kvTitle: string;
  /**
   * Void's ISR cache namespace (`<worker>-isr-cache`), made only when ISR is on. It is off
   * (`routing.isr` in void.config.ts), but remove-all deletes one left by an earlier deploy.
   */
  readonly isrCacheTitle: string;
  /** Its queues' names on Cloudflare (Void's `<worker>-<queue>`). */
  readonly queues: ReadonlyArray<string>;
  /**
   * Added to each rate-limit `namespace_id`: the namespaces belong to the Cloudflare account, so
   * two Workers with the same ids would share counts (staging's tests would use up production's,
   * another instance's sign-ins ours). The instance's block (`rateLimitOffset`) plus 1,000 per
   * environment.
   */
  readonly rateLimitNamespaceOffset: number;
  /** Its Analytics Engine dataset, so one target's counts stay out of another's. */
  readonly dataset: string;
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
  /** Its own secrets in Sigillo: project <service>, the environment named after the target. */
  readonly secrets: SecretsPlace;
}

/** The one way to pick a target: `bun run <script> -- --target staging` (cli/target.ts). */
export const TARGET_FLAG = "--target";

/** A target's every fact, from the instance and its name (the convention above). */
export function deriveTarget(name: DeployTargetName, instance: Instance = INSTANCE): DeployTarget {
  const position = instance.environments.findIndex((environment) => environment.name === name);
  const environment = instance.environments[position];
  if (!environment) {
    throw new Error(
      `${JSON.stringify(name)} is not an environment of this instance (${instance.environments.map((e) => e.name).join(", ")})`,
    );
  }
  const isDefault = position === 0;
  const worker = isDefault ? instance.service : `${instance.service}-${name}`;
  const host = `${worker}.${instance.domain}`;
  return {
    name,
    isDefault,
    protected: environment.protected,
    worker,
    host,
    zone: instance.zone,
    workersDev: instance.workersDevSubdomain
      ? `${worker}.${instance.workersDevSubdomain}.workers.dev`
      : null,
    database: { name: `${worker}-db` },
    kvTitle: `${worker}-kv`,
    isrCacheTitle: `${worker}-isr-cache`,
    queues: REMY_ID_QUEUES.map((queue) => `${worker}-${queue}`),
    rateLimitNamespaceOffset: instance.rateLimitOffset + position * RATE_LIMIT_NAMESPACE_STEP,
    dataset: `${instance.service.replaceAll("-", "_")}_auth${isDefault ? "" : `_${name.replaceAll("-", "_")}`}`,
    sender: `${instance.senderName} <${instance.service}@${host}>`,
    vaultFolder: `Projects/${worker}`,
    fnoxProfile: isDefault ? "default" : name,
    secrets: { project: instance.service, environment: name },
  };
}

/** Every environment of an instance, by name, in the instance's order. */
export function instanceTargets(instance: Instance): Readonly<Record<string, DeployTarget>> {
  return Object.fromEntries(
    instance.environments.map((environment) => [
      environment.name,
      deriveTarget(environment.name, instance),
    ]),
  );
}

/** The instance's environment names, the default one first. */
export const DEPLOY_TARGET_NAMES: ReadonlyArray<DeployTargetName> = INSTANCE.environments.map(
  (environment) => environment.name,
);

export const DEPLOY_TARGETS: Readonly<Record<DeployTargetName, DeployTarget>> =
  instanceTargets(INSTANCE);

/** The default environment of a set of targets (the instance's first). */
export function defaultTargetOf(targets: Readonly<Record<string, DeployTarget>>): DeployTarget {
  const found = Object.values(targets).find((target) => target.isDefault);
  if (!found) {
    throw new Error("the instance has no environment");
  }
  return found;
}

/** What runs when `--target` is absent: the instance's first environment. */
export const DEFAULT_TARGET: DeployTarget = defaultTargetOf(DEPLOY_TARGETS);

/** True for a known target's name. */
export function isDeployTargetName(value: string): value is DeployTargetName {
  return DEPLOY_TARGET_NAMES.includes(value);
}

/** The target REMY_ID_TARGET names: unset means the default one; anything unknown stops the command. */
export function deployTarget(value: string | undefined): DeployTarget {
  const name = value?.trim();
  if (!name) {
    return DEFAULT_TARGET;
  }
  const target = DEPLOY_TARGETS[name];
  if (target) {
    return target;
  }
  throw new Error(
    `REMY_ID_TARGET must be one of ${DEPLOY_TARGET_NAMES.join(", ")}, not ${JSON.stringify(value)} (fnox.toml sets it)`,
  );
}

/** Its origins: the custom domain first (the canonical one), then workers.dev when known. */
export function targetOrigins(target: DeployTarget): readonly [string, ...Array<string>] {
  return target.workersDev
    ? [`https://${target.host}`, `https://${target.workersDev}`]
    : [`https://${target.host}`];
}

/**
 * The target a deployed Worker answers for. First the request's host: a target's custom domain,
 * its workers.dev host, or one of its preview URLs (`<version>-<worker>.<subdomain>.workers.dev`);
 * Cloudflare only hands a Worker requests for its own hosts. Any other host (a local dev server, a
 * test's host, a workers.dev address the instance doesn't name) is the target the Worker was
 * deployed as: `configured`, its WORKER_TARGET_VAR. Without that, the instance's default
 * environment. Only ever one of `targets` (this instance's), never anyone else's.
 */
export function deployTargetForUrl(
  url: string | undefined,
  configured: string | undefined,
  targets: Readonly<Record<string, DeployTarget>> = DEPLOY_TARGETS,
): DeployTarget {
  const host = url && URL.canParse(url) ? new URL(url).hostname.toLowerCase() : "";
  const all = Object.values(targets);
  for (const target of all) {
    const workersDev = target.workersDev;
    if (
      host === target.host ||
      (workersDev && (host === workersDev || host.endsWith(`-${workersDev}`)))
    ) {
      return target;
    }
  }
  const own = configured?.trim();
  return all.find((target) => target.name === own) ?? defaultTargetOf(targets);
}

/**
 * A `bun run` command as a person types it for this target: the default one's as written, another
 * target's with `--target <name>` after the `--` (`bun run setup google -- --wizard --target
 * staging`). Commands the Worker and the CLIs show come through here.
 */
export function targetCommand(command: string, target: DeployTarget): string {
  if (target.isDefault || !command.startsWith("bun run ")) {
    return command;
  }
  const flag = `${TARGET_FLAG} ${target.name}`;
  return command.includes(" -- ") ? `${command} ${flag}` : `${command} -- ${flag}`;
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
        migrations_dir: "./server/db/migrations",
      },
    ],
    kv_namespaces: [{ binding: "KV", ...(ids.kv ? { id: ids.kv } : null) }],
  };
}

/** The rate limits with the target's own namespace ids (the default target's as written). */
export function targetRateLimits<T extends { readonly namespace_id: string }>(
  target: DeployTarget,
  limits: ReadonlyArray<T>,
): Array<T> {
  const offset = target.rateLimitNamespaceOffset;
  return limits.map((limit) =>
    offset === 0 ? limit : { ...limit, namespace_id: String(Number(limit.namespace_id) + offset) },
  );
}
