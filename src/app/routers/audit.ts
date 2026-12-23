// oRPC `audit.*` — same logic as /api/audit (src/lib/audit.ts). `list` is also the MCP `audit_list` tool.
import { listAudit, pruneAuditLogged } from "../../lib/audit";
import { adminOnly, os, sameOrigin } from "./_admin";

export const auditRouter = {
  list: os.audit.list.use(adminOnly).handler(({ context, input }) =>
    listAudit(context.admin.db, {
      limit: input.limit,
      category: input.category ?? null,
      outcome: input.outcome ?? null,
      search: input.search ?? null,
    }),
  ),
  prune: os.audit.prune
    .use(sameOrigin)
    .use(adminOnly)
    .handler(({ context, input }) =>
      pruneAuditLogged(context.admin.db, input.days, context.admin.email, context.admin.meta),
    ),
};
