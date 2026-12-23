// oRPC `clients.*` — same logic as /api/clients (src/lib/clients.ts). `list` is also the MCP
// `clients_list` tool and `delete` the MCP `clients_delete` tool (disabled clients only, D12).
// Access: the contract's rules (clients:read / clients:write / clients:delete), enforced by `os`.
// Each client's events URL (where Remy ID pushes notices about its people; src/lib/security-events.ts,
// plans/identity-lifecycle.md) is kept beside the client and joined in here.
import type { OAuthClient, UpdateClientInput } from "../../contract/admin";
import { isLocalRemyId } from "../../lib/admin";
import type { RedirectContext } from "../../lib/admin";
import { forgetAppClient } from "../../lib/app-registry";
import { deleteDisabledClient, listClients, registerClient, updateClient } from "../../lib/clients";
import {
  deleteClientEventRows,
  getClientEventsUri,
  getClientEventsUriMap,
  parseEventsUriInput,
  saveClientEventsUri,
} from "../../lib/security-events";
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
  list: os.clients.list.handler(async ({ context }) => {
    const { db } = adminOf(context);
    const [{ clients }, eventsUris] = await Promise.all([
      listClients(db),
      getClientEventsUriMap(db),
    ]);
    return {
      clients: clients.map((client) =>
        withEventsUri(client, eventsUris.get(client.clientId) ?? null),
      ),
    };
  }),
  register: os.clients.register.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(async () => {
      // A bad events URL is refused before anything is registered.
      const eventsUri =
        input.eventsUri === undefined ? undefined : parseEventsUriInput(input.eventsUri);
      const result = await registerClient(
        admin.db,
        input,
        admin.email,
        admin.meta,
        redirectsFor(context),
      );
      if (eventsUri !== undefined) {
        await saveClientEventsUri(
          admin.db,
          { clientId: result.clientId, name: input.name, eventsUri },
          admin.email,
          admin.meta,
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
        const { clients } = await listClients(admin.db);
        const client = clients.find((candidate) => candidate.clientId === input.clientId);
        if (!client) {
          return updateClient(admin.db, input, admin.email, admin.meta, redirectsFor(context)); // its 404
        }
        result = { client, clientSecret: null };
      } else {
        result = await updateClient(
          admin.db,
          input,
          admin.email,
          admin.meta,
          redirectsFor(context),
        );
      }
      const stored =
        eventsUri === undefined
          ? await getClientEventsUri(admin.db, input.clientId)
          : await saveClientEventsUri(
              admin.db,
              { clientId: input.clientId, name: result.client.name, eventsUri },
              admin.email,
              admin.meta,
            );
      return { ...result, client: withEventsUri(result.client, stored) };
    });
  }),
  delete: os.clients.delete.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(async () => {
      const result = await deleteDisabledClient(admin.db, input.clientId, admin.email, admin.meta);
      // Its events URL, which people used it, and its notices go with it; an app that used it
      // shows the client as missing (apps.add registers it again).
      await deleteClientEventRows(admin.db, input.clientId);
      await forgetAppClient(admin.db, input.clientId);
      return result;
    });
  }),
};
