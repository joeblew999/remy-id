// /admin/apps, filled in on the server: the viewer and the apps come from the oRPC router in-process
// (src/app/page-rpc.ts). The page gate has already sent anyone who isn't staff away.
import { defineHandler } from "void";
import type { InferProps } from "void";
import { pageRead, pageRpc, pageViewer } from "../../app/page-rpc";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const rpc = await pageRpc(c);
  const [viewer, apps] = await Promise.all([
    pageViewer(c, rpc),
    pageRead(rpc.apps.list({}), "We couldn't load the apps. Refresh the page to try again."),
  ]);
  return { viewer, apps: apps.data?.apps ?? null, loadError: apps.error };
});
