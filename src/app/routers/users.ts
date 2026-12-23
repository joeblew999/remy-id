// oRPC `users.*` — same logic as /api/users (src/lib/users.ts). `list` is also the MCP `users_list` tool.
import { remyIdEnv } from "../../lib/rest-admin";
import { listUsers, revokeUserSessions } from "../../lib/users";
import { adminOnly, os, runAdminAsync, sameOrigin } from "./_admin";

export const usersRouter = {
  list: os.users.list.use(adminOnly).handler(({ context, input }) =>
    listUsers(context.admin.db, remyIdEnv(context.env), {
      search: input.search,
      limit: input.limit,
    }),
  ),
  revokeSessions: os.users.revokeSessions
    .use(sameOrigin)
    .use(adminOnly)
    .handler(({ context, input }) =>
      runAdminAsync(() =>
        revokeUserSessions(context.admin.db, input.userId, context.admin.email, context.admin.meta),
      ),
    ),
};
