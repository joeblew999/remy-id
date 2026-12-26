// /consent, filled in on the server: the app asking (Better Auth's public client fields for the
// request's client_id, the same `/oauth2/public-client` endpoint the page fetched before, called
// server side with this request's cookies), what it asks for (`scope`), and who is signed in
// (`account.me` from the oRPC router in-process, src/app/page-rpc.ts). Allow / Deny stay Better
// Auth calls from the page. This URL carries the OAuth request: never prefetched or cached.
//
// The app's name is its registered `client_name` (its client_id when it has none); a client_id no
// app is registered for names nothing, so a URL can't make the page ask for any name it likes.
import { defineHandler, defineHead } from "void";
import type { InferProps } from "void";
import { getAuth } from "void/auth";
import { pageRpc, pageViewer } from "../app/page-rpc";
import { m } from "../lib/shared/i18n";

export type Props = InferProps<typeof loader>;

/** Public, non-secret client fields from Better Auth's GET /oauth2/public-client. */
interface PublicClient {
  client_uri?: string;
  tos_uri?: string;
  policy_uri?: string;
}

export const loader = defineHandler(async (c) => {
  const clientId = c.req.query("client_id")?.trim() || null;
  const scope = c.req.query("scope") ?? "";
  const rpc = await pageRpc(c);
  const [viewer, found] = await Promise.all([
    pageViewer(c, rpc),
    clientId
      ? getAuth(c)
          .api.getOAuthClientPublic({ query: { client_id: clientId }, headers: c.req.raw.headers })
          .catch(() => null)
      : null,
  ]);
  // Only the fields the page shows; anything else Better Auth answers stays on the server.
  const client: PublicClient | null = found
    ? { client_uri: found.client_uri, tos_uri: found.tos_uri, policy_uri: found.policy_uri }
    : null;
  const appName = found ? found.client_name?.trim() || clientId : null;
  return { appName, scope, client, accountEmail: viewer.user?.email ?? null };
});

export const head = defineHead(() => ({ title: m.allow_access() }));
