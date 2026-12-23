// oRPC `users.*` — same logic as /api/users (src/lib/users.ts). `list` is also the MCP `users_list` tool.
// Access: users:read / users:revoke / users:disable / users:delete (src/contract/admin.ts), enforced
// by `os`. disable/enable/delete: src/lib/identity-lifecycle.ts (plans/identity-lifecycle.md).
import { remyIdEnv } from "../../lib/env";
import {
  countDisabledUsers,
  deleteUserByAdmin,
  disableUser,
  enableUser,
  withDisabledState,
} from "../../lib/identity-lifecycle";
import { listUsers, revokeUserSessions } from "../../lib/users";
import { lifecycleDeps } from "../lifecycle";
import { adminOf, os, runAdminAsync } from "../rpc";

export const usersRouter = {
  list: os.users.list.handler(async ({ context, input }) => {
    const { db } = adminOf(context);
    const list = await listUsers(db, remyIdEnv(context.env), {
      search: input.search,
      limit: input.limit,
    });
    return {
      ...list,
      users: await withDisabledState(db, list.users),
      summary: { ...list.summary, disabledUsers: await countDisabledUsers(db) },
    };
  }),
  revokeSessions: os.users.revokeSessions.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(() => revokeUserSessions(admin.db, input.userId, admin.email, admin.meta));
  }),
  disable: os.users.disable.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(() =>
      disableUser(lifecycleDeps(context, admin), {
        userId: input.userId,
        reason: input.reason,
        actorEmail: admin.email,
      }),
    );
  }),
  enable: os.users.enable.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(() =>
      enableUser(lifecycleDeps(context, admin), { userId: input.userId, actorEmail: admin.email }),
    );
  }),
  delete: os.users.delete.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(() =>
      deleteUserByAdmin(lifecycleDeps(context, admin), {
        userId: input.userId,
        actorEmail: admin.email,
      }),
    );
  }),
};
