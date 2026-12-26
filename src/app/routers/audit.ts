// oRPC `audit.*` — logic in src/lib/audit.ts. `list` is also the MCP `audit_list` tool.
// Access: audit:read / audit:prune (src/contract/admin.ts), enforced by `os`. `notices` lists the
// notices sent to apps (src/lib/security-events.ts), plus the Apple revokes a deletion is still
// retrying (src/lib/provider-revocations.ts), and is the MCP `audit_notices` tool.
import { listAudit, pruneAuditLogged } from "../../lib/admin/audit";
import { readHealth } from "../../lib/setup/health";
import { listProviderRevocations } from "../../lib/auth/provider-revocations";
import { listDeliveries } from "../../lib/auth/security-events";
import { adminOf, os, runAdminAsync } from "../rpc";

export const auditRouter = {
  // Pages (src/contract/paging.ts): a bad cursor is BAD_REQUEST.
  list: os.audit.list.handler(({ input }) =>
    runAdminAsync(() =>
      listAudit({
        cursor: input.cursor ?? null,
        limit: input.limit,
        category: input.category ?? null,
        outcome: input.outcome ?? null,
        search: input.search ?? null,
      }),
    ),
  ),
  prune: os.audit.prune.handler(({ context, input }) => {
    const admin = adminOf(context);
    return pruneAuditLogged(input.days, admin.email, admin.meta, context.audit);
  }),
  notices: os.audit.notices.handler(({ input }) =>
    runAdminAsync(async () => {
      const [notices, revocations] = await Promise.all([
        listDeliveries({
          status: input.status ?? null,
          cursor: input.cursor ?? null,
          limit: input.limit,
        }),
        listProviderRevocations(),
      ]);
      return { ...notices, revocations };
    }),
  ),
  // The health job's checks (src/lib/health.ts), as of now: also the MCP `audit_health` tool.
  health: os.audit.health.handler(() => runAdminAsync(() => readHealth())),
};
