// oRPC `keys.*` — same logic as /api/keys (src/lib/keys.ts). `list` is also the MCP `keys_list` tool.
import { listKeys, pruneKeys, retireKey } from "../../lib/keys";
import { adminOnly, os, runAdminAsync, sameOrigin } from "./_admin";

export const keysRouter = {
  list: os.keys.list.use(adminOnly).handler(({ context }) => listKeys(context.admin.db)),
  retire: os.keys.retire
    .use(sameOrigin)
    .use(adminOnly)
    .handler(({ context, input }) =>
      runAdminAsync(() =>
        retireKey(context.admin.db, input.keyId, context.admin.email, context.admin.meta),
      ),
    ),
  prune: os.keys.prune
    .use(sameOrigin)
    .use(adminOnly)
    .handler(({ context }) => pruneKeys(context.admin.db, context.admin.email, context.admin.meta)),
};
