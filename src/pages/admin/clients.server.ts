// /admin/clients, filled in on the server: the viewer and the OAuth clients come from the oRPC router
// in-process (src/app/page-rpc.ts), a page at a time (`?cursor=` and `?back=`: src/lib/paging.ts).
// The page gate has already sent anyone who isn't staff away.
import { defineHandler } from "void";
import type { InferProps } from "void";
import { pageRead, pageRpc, pageViewer } from "../../app/page-rpc";
import { PAGE_DEFAULT_LIMIT, pageAt } from "../../lib/paging";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const paging = pageAt(c.req.query("cursor"), c.req.query("back"));
  const rpc = await pageRpc(c);
  const [viewer, clients] = await Promise.all([
    pageViewer(c, rpc),
    pageRead(
      rpc.clients.list({ cursor: paging.cursor ?? undefined, limit: PAGE_DEFAULT_LIMIT }),
      "We couldn't load the OAuth clients. Refresh the page to try again.",
    ),
  ]);
  return {
    viewer,
    paging,
    clients: clients.data?.items ?? null,
    nextCursor: clients.data?.nextCursor ?? null,
    summary: clients.data?.summary ?? null,
    loadError: clients.error,
  };
});
