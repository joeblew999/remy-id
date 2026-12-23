// The legacy REST routes, each answered by one oRPC procedure (plans/scopes.md "REST face"): the
// shapes other Remy apps and older scripts still call. src/app/rest-face.ts serves them through the
// same router as /api/rpc (same access rules, same logic, same audit); each route file is one line:
//   export const { GET, POST, PATCH } = restFace("/api/clients");
// Every entry but the `external` one answers with `Deprecation: true` and logs a `legacy_rest`
// line; step 12 deletes them once 14 days pass without a hit. Nothing new goes here: new
// capabilities are procedures only (AGENTS.md). Plain data: the catalog test and the Worker read it.
export const REST_FACE = [
  { method: "POST", path: "/api/clients", rpc: "clients.register", external: true },
  { method: "GET", path: "/api/clients", rpc: "clients.list" },
  { method: "PATCH", path: "/api/clients", rpc: "clients.update" },
  { method: "GET", path: "/api/users", rpc: "users.list" },
  { method: "POST", path: "/api/users", action: "revoke_sessions", rpc: "users.revokeSessions" },
  { method: "GET", path: "/api/audit", rpc: "audit.list" },
  { method: "POST", path: "/api/audit", action: "prune", rpc: "audit.prune" },
  { method: "GET", path: "/api/keys", rpc: "keys.list" },
  { method: "POST", path: "/api/keys", action: "retire", rpc: "keys.retire" },
  { method: "POST", path: "/api/keys", action: "prune", rpc: "keys.prune" },
  { method: "GET", path: "/api/apps", rpc: "account.apps" },
  { method: "GET", path: "/api/grants", rpc: "account.grants.list" },
  { method: "DELETE", path: "/api/grants", rpc: "account.grants.revoke" },
  { method: "GET", path: "/api/me", rpc: "account.me" },
  { method: "GET", path: "/api/config", rpc: "public.config" },
] as const;

export type RestFaceEntry = (typeof REST_FACE)[number];
export type RestFacePath = RestFaceEntry["path"];
export type RestFaceMethod = RestFaceEntry["method"];
export type RestFaceRpc = RestFaceEntry["rpc"];

type DoorOf<E> = E extends { method: infer M extends string; path: infer P extends string }
  ? `${M} ${P}`
  : never;

/** One method on one path ("POST /api/keys"); several entries share a door when they differ by `action`. */
export type RestFaceDoor = DoorOf<RestFaceEntry>;

/** "POST /api/clients", the words the catalog's `rest` column uses. */
export function restDoor(entry: { method: string; path: string }): string {
  return `${entry.method} ${entry.path}`;
}

/** True for the entries other apps rely on: no deprecation notice, kept after step 12. */
export function isExternal(entry: RestFaceEntry): boolean {
  return "external" in entry && entry.external;
}
