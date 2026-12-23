// oRPC `account.*` (src/contract/account.ts): who is calling (`me`, anyone) and the signed-in
// person's own data for /account.
// Access: account:read / account:write, which only a browser session holds (src/lib/access.ts),
// so a signed admin CLI request, an MCP token and anonymous callers are refused (UNAUTHORIZED) and
// a session's writes get the same-origin check as every other write — all by `os`. The caller is
// `selfOf(context).caller`: the session's own user and session id, never input. Same lib functions
// as the legacy REST routes (/api/me, /api/apps, /api/grants), so the staff-only launcher rule and
// the grant audit are identical.
import { meOf } from "../../lib/access";
import { isAdminEmail } from "../../lib/admin";
import { updateOwnName } from "../../lib/account";
import { listLauncherApps } from "../../lib/apps";
import { remyIdEnv } from "../../lib/env";
import { listGrants, revokeGrant } from "../../lib/grants";
import { deleteOwnIdentity, sessionSignedInAt } from "../../lib/identity-lifecycle";
import { listOwnSessions, revokeOtherOwnSessions, revokeOwnSession } from "../../lib/sessions";
import { setUserLocale } from "../../lib/user-locale";
import { lifecycleDeps } from "../lifecycle";
import { os, runAdminAsync, selfOf } from "../rpc";

export const accountRouter = {
  me: os.account.me.handler(({ context }) => meOf(context.credential, remyIdEnv(context.env))),
  profile: {
    update: os.account.profile.update.handler(({ context, input }) => {
      const { caller, db } = selfOf(context);
      return runAdminAsync(() => updateOwnName(db, caller.userId, input.name));
    }),
  },
  /** The caller's language (src/lib/user-locale.ts): the `locale` claim apps get. */
  setLocale: os.account.setLocale.handler(async ({ context, input }) => {
    const { caller, db } = selfOf(context);
    await setUserLocale(db, caller.userId, input.locale);
    return { ok: true as const, locale: input.locale };
  }),
  apps: os.account.apps.handler(async ({ context }) => {
    const { caller, db } = selfOf(context);
    const isStaff = await isAdminEmail(caller.email, remyIdEnv(context.env));
    return { apps: await listLauncherApps(db, { isStaff }) };
  }),
  grants: {
    list: os.account.grants.list.handler(async ({ context }) => {
      const { caller, db } = selfOf(context);
      return { grants: await listGrants(db, caller.userId) };
    }),
    revoke: os.account.grants.revoke.handler(({ context, input }) => {
      const { caller, db, meta } = selfOf(context);
      return revokeGrant(db, caller.userId, caller.email, input.clientId, meta);
    }),
  },
  sessions: {
    list: os.account.sessions.list.handler(async ({ context }) => {
      const { caller, db } = selfOf(context);
      return { sessions: await listOwnSessions(db, caller.userId, caller.sessionId) };
    }),
    revoke: os.account.sessions.revoke.handler(({ context, input }) => {
      const { caller, db } = selfOf(context);
      return runAdminAsync(() =>
        revokeOwnSession(db, caller.userId, caller.sessionId, input.sessionId),
      );
    }),
    revokeOthers: os.account.sessions.revokeOthers.handler(({ context }) => {
      const { caller, db } = selfOf(context);
      return revokeOtherOwnSessions(db, caller.userId, caller.sessionId);
    }),
  },
  /** "Delete my Remy ID" (src/lib/identity-lifecycle.ts): typed email, recent sign-in, apps told. */
  delete: os.account.delete.handler(({ context, input }) => {
    const self = selfOf(context);
    const { caller, db } = self;
    return runAdminAsync(async () =>
      deleteOwnIdentity(lifecycleDeps(context, self), {
        userId: caller.userId,
        confirm: input.confirm,
        sessionCreatedAt: await sessionSignedInAt(db, caller.userId, caller.sessionId),
      }),
    );
  }),
};
