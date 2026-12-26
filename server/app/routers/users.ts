// oRPC `users.*` — logic in src/lib/users.ts. `list` is also the MCP `users_list` tool.
// Access: users:read / users:revoke / users:disable / users:delete / users:merge, and for staff
// (`users.staff.*`) users:read / staff:write / staff:remove (src/contract/admin.ts), enforced by
// `os`. disable/enable/delete: src/lib/identity-lifecycle.ts (plans/identity-lifecycle.md); merge:
// src/lib/identity-merge.ts (plans/mobile-sign-in.md); staff: src/lib/staff-admin.ts.
import { remyIdEnv } from "../../lib/shared/env";
import {
  countDisabledUsers,
  deleteUserByAdmin,
  disableUser,
  enableUser,
  withDisabledState,
} from "../../lib/account/identity-lifecycle";
import { mergeUsers } from "../../lib/account/identity-merge";
import { readStringProp } from "../../lib/setup/setup-spec";
import { addStaff, listStaff, removeStaff } from "../../lib/admin/staff-admin";
import type { StaffDeps } from "../../lib/admin/staff-admin";
import { listUsers, revokeUserSessions } from "../../lib/account/users";
import { requestSite } from "../../lib/setup/worker-site";
import { lifecycleDeps } from "../lifecycle";
import { adminOf, os, runAdminAsync } from "../rpc";
import type { RpcContext } from "../rpc";

/** The Worker's staff list and Access values, and the target this request reached. */
function staffDeps(context: RpcContext): StaffDeps {
  return {
    env: {
      ...remyIdEnv(context.env),
      ACCESS_TEAM_DOMAIN: readStringProp(context.env, "ACCESS_TEAM_DOMAIN"),
      ACCESS_AUD: readStringProp(context.env, "ACCESS_AUD"),
    },
    site: requestSite(context.request?.url, context.env),
  };
}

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
  staff: {
    // One page of the staff added here, plus the whole bootstrap list (ADMIN_EMAILS).
    list: os.users.staff.list.handler(({ context, input }) =>
      runAdminAsync(() => listStaff(staffDeps(context), input)),
    ),
    add: os.users.staff.add.handler(({ context, input }) => {
      const admin = adminOf(context);
      return runAdminAsync(() =>
        addStaff(staffDeps(context), {
          email: input.email,
          actorEmail: admin.email,
          note: context.audit,
        }),
      );
    }),
    remove: os.users.staff.remove.handler(({ context, input }) => {
      const admin = adminOf(context);
      return runAdminAsync(() =>
        removeStaff(staffDeps(context), {
          email: input.email,
          actorEmail: admin.email,
          note: context.audit,
        }),
      );
    }),
  },
};
