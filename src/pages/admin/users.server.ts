// /admin/users, filled in on the server: the viewer, the user list and staff come from the oRPC router
// in-process (src/app/page-rpc.ts), as /api/rpc would answer this request. `?q=` is the search,
// `?cursor=` and `?back=` the page (src/lib/paging.ts pageAt; the Pager links to them).
// The page gate (src/middleware/02.page-gate.ts) has already sent anyone who isn't staff away.
import { defineHandler, defineHead } from "void";
import type { InferProps } from "void";
import { pageRead, pageRpc, pageViewer } from "../../app/page-rpc";
import { adminArea } from "../../lib/admin/admin-catalog";
import { PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT, pageAt } from "../../lib/shared/paging";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const search = c.req.query("q")?.trim() ?? "";
  const paging = pageAt(c.req.query("cursor"), c.req.query("back"));
  const rpc = await pageRpc(c);
  const [viewer, list, staff] = await Promise.all([
    pageViewer(c, rpc),
    pageRead(
      rpc.users.list({
        search: search || undefined,
        cursor: paging.cursor ?? undefined,
        limit: PAGE_DEFAULT_LIMIT,
      }),
      "We couldn't load the users. Refresh the page to try again.",
    ),
    // The staff box (src/components/StaffPanel.tsx): the bootstrap list and the staff added here.
    pageRead(
      rpc.users.staff.list({ limit: PAGE_MAX_LIMIT }),
      "We couldn't load the staff list. Refresh the page to try again.",
    ),
  ]);
  return {
    viewer,
    search,
    paging,
    list: list.data,
    loadError: list.error,
    staff: staff.data,
    staffError: staff.error,
  };
});

// Staff pages stay English: the tab says the area's title (src/lib/admin-catalog.ts).
export const head = defineHead(() => ({ title: adminArea("users").title }));
