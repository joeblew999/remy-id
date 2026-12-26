// /admin/setup, filled in on the server: the viewer and the live checklist come from the oRPC router
// in-process (src/app/page-rpc.ts). setup.status answers anyone (the short view), so the page asks
// for setup:read itself; the page gate has already sent anyone who isn't staff away.
import { HTTPException } from "hono/http-exception";
import { defineHandler, defineHead } from "void";
import type { InferProps } from "void";
import { pageRead, pageRpc, pageViewer } from "../../app/page-rpc";
import { adminArea } from "../../lib/admin/admin-catalog";
import { ADMIN_MESSAGES } from "../../lib/admin/admin";
import { can } from "../../lib/auth/viewer";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const rpc = await pageRpc(c);
  const viewer = await pageViewer(c, rpc);
  if (!viewer.signedIn) {
    throw new HTTPException(401, { message: ADMIN_MESSAGES.signInRequired });
  }
  if (!can(viewer, "setup:read")) {
    throw new HTTPException(403, { message: ADMIN_MESSAGES.adminRequired });
  }
  const setup = await pageRead(rpc.setup.status({}), "Could not load setup status.");
  return { viewer, setup: setup.data, loadError: setup.error };
});

// Staff pages stay English: the tab says the area's title (src/lib/admin-catalog.ts).
export const head = defineHead(() => ({ title: adminArea("setup").title }));
