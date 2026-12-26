// The Worker env (`c.env`) narrowed to the bindings remy-id's own code reads.
import type { RemyIdEnv } from "../admin/admin";

function isRemyIdEnv(env: unknown): env is RemyIdEnv {
  return typeof env === "object" && env !== null;
}

/** Narrows the Worker env (`c.env`) to the bindings remy-id's admin code reads. */
export function remyIdEnv(env: unknown): RemyIdEnv {
  return isRemyIdEnv(env) ? env : {};
}
