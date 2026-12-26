// /admin/clients, filled in on the server: the viewer, the OAuth clients and the newest registration
// credentials come from the oRPC router in-process (src/app/page-rpc.ts), the clients a page at a
// time (`?cursor=` and `?back=`: src/lib/paging.ts).
// The page gate has already sent anyone who isn't staff away.
import { defineHandler, defineHead } from "void";
import type { InferProps } from "void";
import { pageRead, pageRpc, pageViewer } from "../../app/page-rpc";
import { adminArea } from "../../lib/admin/admin-catalog";
import { PAGE_DEFAULT_LIMIT, pageAt } from "../../lib/shared/paging";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const paging = pageAt(c.req.query("cursor"), c.req.query("back"));
  const rpc = await pageRpc(c);
  const [viewer, clients, credentials] = await Promise.all([
    pageViewer(c, rpc),
    pageRead(
      rpc.clients.list({ cursor: paging.cursor ?? undefined, limit: PAGE_DEFAULT_LIMIT }),
      "We couldn't load the OAuth clients. Refresh the page to try again.",
    ),
    // The newest registration credentials (plans/product.md stage 7); the CLI pages through all.
    pageRead(
      rpc.clients.credentials.list({ limit: PAGE_DEFAULT_LIMIT }),
      "We couldn't load the registration credentials. Refresh the page to try again.",
    ),
  ]);
  return {
    viewer,
    paging,
    clients: clients.data?.items ?? null,
    nextCursor: clients.data?.nextCursor ?? null,
    summary: clients.data?.summary ?? null,
    loadError: clients.error,
    credentials: credentials.data?.items ?? null,
    moreCredentials: Boolean(credentials.data?.nextCursor),
    credentialsError: credentials.error,
  };
});

// Staff pages stay English: the tab says the area's title (src/lib/admin-catalog.ts).
export const head = defineHead(() => ({ title: adminArea("clients").title }));
