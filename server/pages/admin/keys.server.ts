// /admin/keys, filled in on the server: the viewer and the signing keys come from the oRPC router
// in-process (src/app/page-rpc.ts). The page gate has already sent anyone who isn't staff away.
import { defineHandler, defineHead } from "void";
import type { InferProps } from "void";
import { pageRead, pageRpc, pageViewer } from "../../app/page-rpc";
import { adminArea } from "../../lib/admin/admin-catalog";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const rpc = await pageRpc(c);
  const [viewer, keys] = await Promise.all([
    pageViewer(c, rpc),
    pageRead(
      rpc.keys.list({}),
      "We couldn't load the signing keys. Refresh the page to try again.",
    ),
  ]);
  return { viewer, keys: keys.data?.keys ?? null, loadError: keys.error };
});

// Staff pages stay English: the tab says the area's title (src/lib/admin-catalog.ts).
export const head = defineHead(() => ({ title: adminArea("keys").title }));
