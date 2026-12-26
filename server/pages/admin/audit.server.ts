// /admin/audit, filled in on the server: the viewer, the audit events for the page's filters
// (`?category=`, `?outcome=`, `?q=`, the page at `?cursor=` and `?back=`: src/lib/paging.ts) and the
// newest notices to apps come from the oRPC router in-process (src/app/page-rpc.ts). The page gate
// has already sent anyone who isn't staff away.
import { defineHandler, defineHead } from "void";
import type { InferProps } from "void";
import { pageRead, pageRpc, pageViewer } from "../../app/page-rpc";
import { adminArea, AUDIT_CATEGORIES, AUDIT_OUTCOMES } from "../../lib/admin/admin-catalog";
import { PAGE_DEFAULT_LIMIT, pageAt } from "../../lib/shared/paging";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const rawCategory = c.req.query("category");
  const rawOutcome = c.req.query("outcome");
  const category = AUDIT_CATEGORIES.find((word) => word === rawCategory);
  const outcome = AUDIT_OUTCOMES.find((word) => word === rawOutcome);
  const search = c.req.query("q")?.trim() ?? "";
  const paging = pageAt(c.req.query("cursor"), c.req.query("back"));
  const rpc = await pageRpc(c);
  const [viewer, audit, notices] = await Promise.all([
    pageViewer(c, rpc),
    pageRead(
      rpc.audit.list({
        cursor: paging.cursor ?? undefined,
        limit: PAGE_DEFAULT_LIMIT,
        category,
        outcome,
        search: search || undefined,
      }),
      "We couldn't load the audit log. Refresh the page to try again.",
    ),
    pageRead(
      rpc.audit.notices({ limit: PAGE_DEFAULT_LIMIT }),
      "We couldn't load the notices to apps. Refresh the page to try again.",
    ),
  ]);
  return {
    viewer,
    filters: {
      category: category ?? ("all" as const),
      outcome: outcome ?? ("all" as const),
      search,
    },
    paging,
    audit: audit.data
      ? {
          events: audit.data.items,
          nextCursor: audit.data.nextCursor,
          matched: audit.data.matched,
          summary: audit.data.summary24h,
        }
      : null,
    loadError: audit.error,
    notices: notices.data,
    noticesError: notices.error,
  };
});

// Staff pages stay English: the tab says the area's title (src/lib/admin-catalog.ts).
export const head = defineHead(() => ({ title: adminArea("audit").title }));
