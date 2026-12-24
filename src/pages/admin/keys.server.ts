// /admin/keys, filled in on the server: the viewer and the signing keys come from the oRPC router
// in-process (src/app/page-rpc.ts). The page gate has already sent anyone who isn't staff away.
import { defineHandler } from "void";
import type { InferProps } from "void";
import { pageRead, pageRpc, pageViewer } from "../../app/page-rpc";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const rpc = await pageRpc(c);
  const [viewer, keys] = await Promise.all([
    pageViewer(c, rpc),
    pageRead(rpc.keys.list({}), "Could not load signing keys."),
  ]);
  return { viewer, keys: keys.data?.keys ?? null, loadError: keys.error };
});
