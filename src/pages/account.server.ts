// /account, filled in on the server: who is looking and their apps, connected apps, devices and
// sign-in methods come from the oRPC router in-process (src/app/page-rpc.ts), as /api/rpc would
// answer this request. One list failing still shows the rest (`loadError: "partial"`, worded by
// the page in its language). The page gate (src/middleware/02.page-gate.ts) needs a session here.
import { defineHandler, defineHead } from "void";
import type { InferProps } from "void";
import { pageRead, pageRpc, pageViewer } from "../app/page-rpc";
import { m } from "../lib/i18n";
import { can } from "../lib/viewer";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const rpc = await pageRpc(c);
  const viewer = await pageViewer(c, rpc);
  if (!viewer.user || !can(viewer, "account:read")) {
    // Signed out (the gate normally sends them to /sign-in first): the page says so.
    return { viewer, apps: [], grants: [], sessions: [], methods: null, loadError: null };
  }
  const [apps, grants, sessions, methods] = await Promise.all([
    pageRead(rpc.account.apps({}), ""),
    pageRead(rpc.account.grants.list({}), ""),
    pageRead(rpc.account.sessions.list({}), ""),
    pageRead(rpc.account.methods.list({}), ""),
  ]);
  const partial = [apps, grants, sessions, methods].some((read) => read.error !== null);
  return {
    viewer,
    apps: apps.data?.apps ?? [],
    grants: grants.data?.grants ?? [],
    sessions: sessions.data?.sessions ?? [],
    methods: methods.data,
    loadError: partial ? ("partial" as const) : null,
  };
});

export const head = defineHead(() => ({ title: m.nav_account() }));
