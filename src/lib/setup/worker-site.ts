// The Worker's own site: the facts of the target a request reached (src/lib/setup-spec.ts
// RemyIdSite). By the request's host when it is one of the instance's addresses, else by the target
// this Worker was deployed as (its WORKER_TARGET_VAR, which void.config.ts sets), else the
// instance's default environment: always one of this instance's targets, never another's
// (src/lib/deploy-targets.ts deployTargetForUrl). Worker code only; the CLIs know their target
// from the target runner (cli/_lib.ts cliSite).
//
// The instance is the Worker's own: its WORKER_INSTANCE_VAR when set (a Worker deployed from a
// release bundle by `remy-id self-host`, whose build carries only a placeholder instance), else the
// one compiled in (a Worker built from its operator's checkout by `bun run deploy`).
import { WORKER_INSTANCE_VAR, WORKER_TARGET_VAR } from "./deploy-targets";
import { INSTANCE, parseInstance } from "./instance";
import type { Instance } from "./instance";
import { readStringProp, siteForUrl } from "./setup-spec";
import type { RemyIdSite } from "./setup-spec";

/** The target this Worker was deployed as, from its env ("" when the var is absent). */
export function configuredTarget(workerEnv: unknown): string {
  return readStringProp(workerEnv, WORKER_TARGET_VAR);
}

/** The last instance read from the var, by its text: parsed once per isolate. */
let cached: { readonly raw: string; readonly instance: Instance } | null = null;

/**
 * The instance this Worker runs as: its WORKER_INSTANCE_VAR (checked like every instance file),
 * else the compiled-in one. A var that isn't a valid instance stops the request with the field it
 * is wrong in: a Worker never answers as a placeholder or as another operator's instance.
 */
export function workerInstance(workerEnv: unknown): Instance {
  const raw = readStringProp(workerEnv, WORKER_INSTANCE_VAR);
  if (!raw) {
    return INSTANCE;
  }
  if (cached?.raw === raw) {
    return cached.instance;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${WORKER_INSTANCE_VAR} is not JSON: deploy again with remy-id self-host`);
  }
  const instance = parseInstance(parsed, WORKER_INSTANCE_VAR);
  cached = { raw, instance };
  return instance;
}

/** The facts of the target a request (or origin) reached, on the Worker whose env this is. */
export function requestSite(url: string | undefined, workerEnv: unknown): RemyIdSite {
  return siteForUrl(url, configuredTarget(workerEnv), workerInstance(workerEnv));
}
