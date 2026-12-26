// Response headers the plain HTTP endpoints share (the REST face, /api/rpc signature refusals),
// and remyIdEnv for older imports (it lives in src/lib/env.ts). The legacy routes themselves are
// served from the oRPC contract (src/app/rest-face.ts); nothing here checks who is calling.
export { remyIdEnv } from "../shared/env";

export const NO_STORE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;
