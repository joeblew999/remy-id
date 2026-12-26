// The home page, filled in on the server: whether someone is signed in (`account.me` from the oRPC
// router in-process, src/app/page-rpc.ts) picks its one button, and the header's links.
import { defineHandler, defineHead } from "void";
import type { InferProps } from "void";
import { pageRpc, pageViewer } from "../app/page-rpc";
import { m } from "../lib/shared/i18n";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const viewer = await pageViewer(c, await pageRpc(c));
  return { signedIn: viewer.signedIn };
});

export const head = defineHead(() => ({ title: m.home_title() }));
