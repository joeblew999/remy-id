// oRPC `account.*` (src/contract/account.ts): who is calling (`me`, anyone) and the signed-in
// person's own data for /account.
// Access: account:read / account:write, which only a browser session holds (src/lib/access.ts),
// so a signed admin CLI request, an MCP token and anonymous callers are refused (UNAUTHORIZED) and
// a session's writes get the same-origin check as every other write — all by `os`. The caller is
// `selfOf(context).caller`: the session's own user and session id, never input. Same lib functions
// as the legacy REST routes (/api/me, /api/apps, /api/grants), so the staff-only launcher rule and
// the grant audit are identical.
import { ORPCError } from "@orpc/server";
import { meOf } from "../../lib/access";
import { isAdminEmail } from "../../lib/admin";
import { updateOwnName } from "../../lib/account";
import {
  disconnectMethod,
  listMethods,
  startConnect,
  useMethodAddress,
} from "../../lib/account-methods";
import { listLauncherApps } from "../../lib/apps";
import { remyIdEnv } from "../../lib/env";
import { listGrants, revokeGrant } from "../../lib/grants";
import { deleteOwnIdentity, sessionSignedInAt } from "../../lib/identity-lifecycle";
import { listOwnSessions, revokeOtherOwnSessions, revokeOwnSession } from "../../lib/sessions";
import { setUserLocale } from "../../lib/user-locale";
import type { AccountAuthPort } from "../account-auth";
import { lifecycleDeps } from "../lifecycle";
import { os, runAdminAsync, selfOf } from "../rpc";
import type { RpcContext } from "../rpc";

/** This request's account linking (src/app/account-auth.ts); only /api/rpc sessions have it. */
function accountPort(context: RpcContext): AccountAuthPort {
  if (!context.account) {
    throw new ORPCError("INTERNAL_SERVER_ERROR", {
      message: "This transport can't connect sign-in methods; use /account.",
    });
  }
  return context.account;
}

/** Providers on offer; none when the transport has no linking (the list still shows the links). */
async function offered(context: RpcContext): Promise<ReadonlyArray<string>> {
  return context.account ? context.account.providers() : [];
}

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
  methods: {
    list: os.account.methods.list.handler(async ({ context }) => {
      const { caller, db } = selfOf(context);
      return runAdminAsync(async () =>
        listMethods(db, remyIdEnv(context.env), {
          userId: caller.userId,
          sessionCreatedAt: await sessionSignedInAt(db, caller.userId, caller.sessionId),
          offered: await offered(context),
        }),
      );
    }),
    connect: os.account.methods.connect.handler(({ context, input }) => {
      const { caller, db } = selfOf(context);
      const port = accountPort(context);
      return runAdminAsync(async () =>
        startConnect(db, {
          userId: caller.userId,
          provider: input.provider,
          offered: await port.providers(),
          starter: port,
        }),
      );
    }),
    disconnect: os.account.methods.disconnect.handler(({ context, input }) => {
      const { caller, db, meta } = selfOf(context);
      return runAdminAsync(async () =>
        disconnectMethod(
          {
            db,
            env: remyIdEnv(context.env),
            meta,
            requestUrl: context.request?.url ?? null,
          },
          {
            userId: caller.userId,
            methodId: input.methodId,
            sessionCreatedAt: await sessionSignedInAt(db, caller.userId, caller.sessionId),
          },
        ),
      );
    }),
  },
  email: {
    use: os.account.email.use.handler(({ context, input }) => {
      const self = selfOf(context);
      return runAdminAsync(() =>
        useMethodAddress(lifecycleDeps(context, self), {
          userId: self.caller.userId,
          methodId: input.methodId,
        }),
      );
    }),
  },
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
