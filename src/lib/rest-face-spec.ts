// The REST face (plans/scopes.md "REST face"): the one legacy REST route other Remy apps' setup
// scripts still call, answered by an oRPC procedure. src/app/rest-face.ts serves it through the same
// router as /api/rpc (same access rule, same logic, same audit); its route file is one line:
//   export const { POST } = restFace("/api/clients");
// The other 14 legacy routes were deleted on 2026-12-24 (plans/scopes.md step 12). Nothing new goes
// here: new capabilities are procedures only (AGENTS.md). Plain data: the catalog test reads it.
export const REST_FACE = [
  { method: "POST", path: "/api/clients", rpc: "clients.register" },
] as const;

export type RestFaceEntry = (typeof REST_FACE)[number];
export type RestFacePath = RestFaceEntry["path"];
export type RestFaceRpc = RestFaceEntry["rpc"];

/** "POST /api/clients", the words the catalog's `rest` column uses. */
export function restDoor(entry: { method: string; path: string }): string {
  return `${entry.method} ${entry.path}`;
}
