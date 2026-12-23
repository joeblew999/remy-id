// oRPC `clients.*` — same logic as /api/clients (src/lib/clients.ts). `list` is also the MCP `clients_list` tool.
import { listClients, registerClient, updateClient } from "../../lib/clients";
import { adminOnly, os, runAdminAsync, sameOrigin } from "./_admin";

export const clientsRouter = {
  list: os.clients.list.use(adminOnly).handler(({ context }) => listClients(context.admin.db)),
  register: os.clients.register
    .use(sameOrigin)
    .use(adminOnly)
    .handler(({ context, input }) =>
      runAdminAsync(() =>
        registerClient(context.admin.db, input, context.admin.email, context.admin.meta),
      ),
    ),
  update: os.clients.update
    .use(sameOrigin)
    .use(adminOnly)
    .handler(({ context, input }) =>
      runAdminAsync(() =>
        updateClient(context.admin.db, input, context.admin.email, context.admin.meta),
      ),
    ),
};
