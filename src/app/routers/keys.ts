// oRPC `keys.*` — same logic as /api/keys (src/lib/keys.ts). `list` is also the MCP `keys_list` tool.
// Access: keys:read / keys:write / keys:prune (src/contract/admin.ts), enforced by `os`.
import { listKeys, pruneKeys, retireKey } from "../../lib/keys";
import { adminOf, os, runAdminAsync } from "../rpc";

export const keysRouter = {
  list: os.keys.list.handler(({ context }) => listKeys(adminOf(context).db)),
  retire: os.keys.retire.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(() => retireKey(admin.db, input.keyId, admin.email, admin.meta));
  }),
  prune: os.keys.prune.handler(({ context }) => {
    const admin = adminOf(context);
    return pruneKeys(admin.db, admin.email, admin.meta);
  }),
};
