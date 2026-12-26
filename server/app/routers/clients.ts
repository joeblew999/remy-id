// oRPC `clients.*` — same logic as /api/clients (src/lib/clients.ts). `list` is also the MCP
// `clients_list` tool and `delete` the MCP `clients_delete` tool (disabled clients only, D12).
// `credentials.*`: registration credentials (src/lib/registration-credentials.ts), what an app's
// setup script sends on POST /api/clients; `register` keeps such a caller to its own client.
// Access: the contract's rules (clients:read / clients:write / clients:delete), enforced by `os`.
// Each client's events URL (where Remy ID pushes notices about its people; src/lib/security-events.ts,
// plans/identity-lifecycle.md) is kept beside the client and joined in here.
import type { OAuthClient, UpdateClientInput } from "../../contract/admin";
import { isLocalRemyId } from "../../lib/admin/admin";
import type { RedirectContext } from "../../lib/admin/admin";
import { forgetAppClient } from "../../lib/admin/app-registry";
import {
  deleteDisabledClient,
  findClient,
  listClients,
  registerClient,
  updateClient,
} from "../../lib/admin/clients";
import {
  issueRegistrationCredential,
  listRegistrationCredentials,
  revokeRegistrationCredential,
} from "../../lib/admin/registration-credentials";
import {
  deleteClientEventRows,
  getClientEventsUri,
  getClientEventsUriMap,
  parseEventsUriInput,
  saveClientEventsUri,
} from "../../lib/auth/security-events";
import { adminOf, os, runAdminAsync } from "../rpc";
import type { RpcContext } from "../rpc";

function withEventsUri(client: OAuthClient, eventsUri: string | null): OAuthClient {
  return { ...client, eventsUri };
}

/**
 * Which redirect rules apply (src/lib/admin.ts validateRedirectUri): a request to a local Remy ID
 * (http://localhost) lets web clients use http loopback redirects; anything else is production.
 */
function redirectsFor(context: RpcContext): RedirectContext {
  return { local: isLocalRemyId(context.request?.url) };
}

/** Only clientId and eventsUri sent: no other field of the client changes (and no extra audit). */
function onlyEventsUri(input: UpdateClientInput): boolean {
  const { clientId: _clientId, eventsUri: _eventsUri, ...rest } = input;
  return Object.values(rest).every((value) => value === undefined);
}

export const clientsRouter = {
  // One page (src/contract/paging.ts), or the one client asked for; a bad cursor is BAD_REQUEST.
  list: os.clients.list.handler(({ input }) =>
    runAdminAsync(async () => {
      const [page, eventsUris] = await Promise.all([
        listClients({ cursor: input.cursor, limit: input.limit, clientId: input.clientId }),
        getClientEventsUriMap(),
      ]);
      return {
        ...page,
        items: page.items.map((client) =>
          withEventsUri(client, eventsUris.get(client.clientId) ?? null),
        ),
      };
    }),
  ),
  register: os.clients.register.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(async () => {
      // A bad events URL is refused before anything is registered.
      const eventsUri =
        input.eventsUri === undefined ? undefined : parseEventsUriInput(input.eventsUri);
      const result = await registerClient(
        input,
        admin.email,
        admin.meta,
        redirectsFor(context),
        context.audit,
        admin.registration,
      );
      if (eventsUri !== undefined) {
        await saveClientEventsUri(
          { clientId: result.clientId, name: input.name, eventsUri },
          admin.email,
          admin.meta,
          context.audit,
        );
      }
      return result;
    });
  }),
  update: os.clients.update.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(async () => {
      const eventsUri =
        input.eventsUri === undefined ? undefined : parseEventsUriInput(input.eventsUri);
      let result;
      if (eventsUri !== undefined && onlyEventsUri(input)) {
        const client = await findClient(input.clientId);
        if (!client) {
          // Its 404.
          return updateClient(input, admin.email, admin.meta, redirectsFor(context), context.audit);
        }
        result = { client, clientSecret: null };
      } else {
        result = await updateClient(
          input,
          admin.email,
          admin.meta,
          redirectsFor(context),
          context.audit,
        );
      }
      const stored =
        eventsUri === undefined
          ? await getClientEventsUri(input.clientId)
          : await saveClientEventsUri(
              { clientId: input.clientId, name: result.client.name, eventsUri },
              admin.email,
              admin.meta,
              context.audit,
            );
      return { ...result, client: withEventsUri(result.client, stored) };
    });
  }),
  delete: os.clients.delete.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(async () => {
      const result = await deleteDisabledClient(
        input.clientId,
        admin.email,
        admin.meta,
        context.audit,
      );
      // Its events URL, which people used it, and its notices go with it; an app that used it
      // shows the client as missing (apps.add registers it again).
      await deleteClientEventRows(input.clientId);
      await forgetAppClient(input.clientId);
      return result;
    });
  }),
  credentials: {
    // One page, newest first; a bad cursor is BAD_REQUEST.
    list: os.clients.credentials.list.handler(({ input }) =>
      runAdminAsync(() =>
        listRegistrationCredentials({
          cursor: input.cursor,
          limit: input.limit,
          clientId: input.clientId,
        }),
      ),
    ),
    issue: os.clients.credentials.issue.handler(({ context, input }) => {
      const admin = adminOf(context);
      return runAdminAsync(() =>
        issueRegistrationCredential(input, admin.email, admin.meta, context.audit),
      );
    }),
    revoke: os.clients.credentials.revoke.handler(({ context, input }) => {
      const admin = adminOf(context);
      return runAdminAsync(() =>
        revokeRegistrationCredential(input.credentialId, admin.email, admin.meta, context.audit),
      );
    }),
  },
};
