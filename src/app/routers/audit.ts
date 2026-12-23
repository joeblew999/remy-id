// oRPC `audit.*` — same logic as /api/audit (src/lib/audit.ts). `list` is also the MCP `audit_list` tool.
// Access: audit:read / audit:prune (src/contract/admin.ts), enforced by `os`. `notices` lists the
// notices sent to apps (src/lib/security-events.ts), plus the Apple revokes a deletion is still
// retrying (src/lib/provider-revocations.ts), and is the MCP `audit_notices` tool.
import { listAudit, pruneAuditLogged } from "../../lib/audit";
import { listProviderRevocations } from "../../lib/provider-revocations";
import { listDeliveries } from "../../lib/security-events";
import { adminOf, os } from "../rpc";

export const auditRouter = {
  list: os.audit.list.handler(({ context, input }) =>
    listAudit(adminOf(context).db, {
      limit: input.limit,
      category: input.category ?? null,
      outcome: input.outcome ?? null,
      search: input.search ?? null,
    }),
  ),
  prune: os.audit.prune.handler(({ context, input }) => {
    const admin = adminOf(context);
    return pruneAuditLogged(admin.db, input.days, admin.email, admin.meta);
  }),
  notices: os.audit.notices.handler(async ({ context, input }) => {
    const db = adminOf(context).db;
    const [notices, revocations] = await Promise.all([
      listDeliveries(db, { status: input.status ?? null, limit: input.limit ?? null }),
      listProviderRevocations(db),
    ]);
    return { ...notices, revocations };
  }),
};
