// The Worker's own site: the facts of the target a request reached (src/lib/setup-spec.ts
// RemyIdSite). By the request's host when it is one of the instance's addresses, else by the target
// this Worker was deployed as (its WORKER_TARGET_VAR, which void.config.ts sets), else the
// instance's default environment: always one of this instance's targets, never another's
// (src/lib/deploy-targets.ts deployTargetForUrl). Worker code only; the CLIs know their target
// from the target runner (cli/_lib.ts cliSite).
import { WORKER_TARGET_VAR } from "./deploy-targets";
import { readStringProp, siteForUrl } from "./setup-spec";
import type { RemyIdSite } from "./setup-spec";

/** The target this Worker was deployed as, from its env ("" when the var is absent). */
export function configuredTarget(workerEnv: unknown): string {
  return readStringProp(workerEnv, WORKER_TARGET_VAR);
}

/** The facts of the target a request (or origin) reached, on the Worker whose env this is. */
export function requestSite(url: string | undefined, workerEnv: unknown): RemyIdSite {
  return siteForUrl(url, configuredTarget(workerEnv));
}
