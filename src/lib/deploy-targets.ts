// Where `void deploy` sends Remy ID: production, or staging, a second Remy ID to prove a change on
// first (AGENTS.md "Staging: deploy there first"). Imported by void.config.ts (a relative import,
// as Void asks), the tests and the CLI: plain data, no imports.
//
// Void deploys one Worker per project config and has no named environments on direct Cloudflare
// (node_modules/void/docs/reference/cli/deploy.md), and it doesn't tell void.config.ts where it is
// deploying, so the config reads a variable of our own (reference/cloudflare-platform-support.md,
// "Deploying to Both"): REMY_ID_TARGET, which the fnox profile sets (fnox.toml). The default
// profile says production; `fnox -P staging` says staging and hands over staging's own secrets,
// so a target and the other target's secrets never meet.
//
// Each target names everything that belongs to its Worker. void.lock.json holds what Void resolved
// for the last target a command ran with, and what void.config.ts sets wins over it
// (reference/config.md, `cloudflare`), so neither target can pick up the other's Worker, custom
// domain, D1 database, KV namespace or rate-limit counters from the lock.

export const DEPLOY_TARGET_NAMES = ["production", "staging"] as const;
export type DeployTargetName = (typeof DEPLOY_TARGET_NAMES)[number];

export interface DeployTarget {
  readonly name: DeployTargetName;
  /** The Worker's name on Cloudflare. */
  readonly worker: string;
  /** Its custom domain: `void deploy` attaches it, and Cloudflare makes the DNS record. */
  readonly host: string;
  /** Its D1 database. Without an id, `void deploy` adopts the database of that name or creates it. */
  readonly database: { readonly name: string; readonly id?: string };
  /** Its KV namespace's id. Without one, `void deploy` adopts `<worker>-kv` or creates it. */
  readonly kvId?: string;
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
}

export const DEPLOY_TARGETS: Readonly<Record<DeployTargetName, DeployTarget>> = {
  production: {
    name: "production",
    worker: "remy-id",
    host: "remy-id.ubuntusoftware.net",
    database: { name: "remy-id-db", id: "856ec34a-9158-4257-95f7-02fa29c0f4ec" },
    kvId: "a44d1eece0254be699723283723b8245",
    rateLimitNamespaceOffset: 0,
    datasetSuffix: "",
    // The sign-in site's own hostname as a sending subdomain (onboarded 2026-12-24), so its
    // reputation and Cloudflare suppression list are Remy ID's alone; `ubuntusoftware.net` is shared.
    sender: "remy-id <remy-id@remy-id.ubuntusoftware.net>",
  },
  staging: {
    name: "staging",
    worker: "remy-id-staging",
    host: "remy-id-staging.ubuntusoftware.net",
    // Created by the first staging deploy (2026-12-24). Pinned: without the id a build drops it and
    // `void deploy` refuses to migrate ("D1 database identity changed").
    database: { name: "remy-id-staging-db", id: "21200731-aff5-4fe9-af86-da3c4da91935" },
    kvId: "10cb3897153e4e7f973714daa19d025b",
    rateLimitNamespaceOffset: 1000,
    datasetSuffix: "_staging",
    // Its own host, so staging's mail never touches production's reputation or suppression list.
    sender: "remy-id <remy-id@remy-id-staging.ubuntusoftware.net>",
  },
};

/** The target REMY_ID_TARGET names: unset means production; anything unknown stops the command. */
export function deployTarget(value: string | undefined): DeployTarget {
  const name = value?.trim() || "production";
  if (name === "production" || name === "staging") {
    return DEPLOY_TARGETS[name];
  }
  throw new Error(
    `REMY_ID_TARGET must be "production" or "staging", not ${JSON.stringify(value)} (fnox.toml sets it)`,
  );
}

/** The `cloudflare` keys of void.config.ts that belong to one Worker. */
export function cloudflareTargetConfig(target: DeployTarget) {
  return {
    name: target.worker,
    routes: [{ pattern: target.host, custom_domain: true }],
    d1_databases: [
      {
        binding: "DB",
        database_name: target.database.name,
        ...(target.database.id ? { database_id: target.database.id } : null),
        migrations_dir: "./src/db/migrations",
      },
    ],
    kv_namespaces: [{ binding: "KV", ...(target.kvId ? { id: target.kvId } : null) }],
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
