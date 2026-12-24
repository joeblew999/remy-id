// /sign-in, filled in on the server: which ways in are on (`public.config`: email codes, Google,
// Apple, Turnstile) comes from the oRPC router in-process (src/app/page-rpc.ts), and the header's
// links from who is looking. Signing in stays Better Auth's, from the page. This URL carries the
// OAuth request (codes, states, signatures): it is never prefetched or cached (no-store,
// src/middleware/03.security-headers.ts).
import { defineHandler } from "void";
import type { InferProps } from "void";
import { pageRpc, pageViewer } from "../app/page-rpc";
import type { PublicConfig } from "../contract/public";

export type Props = InferProps<typeof loader>;

export const loader = defineHandler(async (c) => {
  const rpc = await pageRpc(c);
  const [, config] = await Promise.all([
    pageViewer(c, rpc),
    // Unknown: the email form alone, as before the config said otherwise.
    rpc.public.config({}).catch((): PublicConfig => ({})),
  ]);
  return { config };
});
