// oRPC `users.*` — logic in src/lib/users.ts. `list` is also the MCP `users_list` tool.
// Access: users:read / users:revoke / users:disable / users:delete / users:merge
// (src/contract/admin.ts), enforced by `os`. disable/enable/delete: src/lib/identity-lifecycle.ts
// (plans/identity-lifecycle.md); merge: src/lib/identity-merge.ts (plans/mobile-sign-in.md).
import { remyIdEnv } from "../../lib/env";
import {
  countDisabledUsers,
  deleteUserByAdmin,
  disableUser,
  enableUser,
  withDisabledState,
} from "../../lib/identity-lifecycle";
import { mergeUsers } from "../../lib/identity-merge";
import { listUsers, revokeUserSessions } from "../../lib/users";
import { lifecycleDeps } from "../lifecycle";
import { adminOf, os, runAdminAsync } from "../rpc";

export const usersRouter = {
  // One page (src/contract/paging.ts); a bad cursor is BAD_REQUEST.
  list: os.users.list.handler(({ context, input }) =>
    runAdminAsync(async () => {
      const list = await listUsers(remyIdEnv(context.env), {
        search: input.search,
        cursor: input.cursor,
        limit: input.limit,
      });
      return {
        ...list,
        items: await withDisabledState(list.items),
        summary: { ...list.summary, disabledUsers: await countDisabledUsers() },
      };
    }),
  ),
  revokeSessions: os.users.revokeSessions.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(() =>
      revokeUserSessions(input.userId, admin.email, admin.meta, context.audit),
    );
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
  merge: os.users.merge.handler(({ context, input }) => {
    const admin = adminOf(context);
    return runAdminAsync(() =>
      mergeUsers(lifecycleDeps(context, admin), {
        keepUserId: input.keepUserId,
        mergeUserId: input.mergeUserId,
        includeDisabled: input.includeDisabled,
        actorEmail: admin.email,
      }),
    );
  }),
};
