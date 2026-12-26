// oRPC `keys.*` — logic in src/lib/keys.ts. `list` is also the MCP `keys_list` tool.
// Access: keys:read / keys:write / keys:prune / keys:revoke (src/contract/admin.ts), enforced by `os`.
import { listKeys, pruneKeys, retireKey, revokeKey } from "../../lib/auth/keys";
import { adminOf, os, runAdminAsync } from "../rpc";

export const keysRouter = {
  list: os.keys.list.handler(() => listKeys()),
  retire: os.keys.retire.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(() => retireKey(input.keyId, admin.email, admin.meta, context.audit));
  }),
  prune: os.keys.prune.handler(({ context }) => {
    const admin = adminOf(context);
    return pruneKeys(admin.email, admin.meta, context.audit);
  }),
  revoke: os.keys.revoke.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(() => revokeKey(input.keyId, admin.email, admin.meta, context.audit));
  }),
};
