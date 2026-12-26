// oRPC `account.*` (src/contract/account.ts): who is calling (`me`, anyone) and the signed-in
// person's own data for /account.
// Access: account:read / account:write, which only a browser session holds (src/lib/access.ts),
// so a signed admin CLI request, an MCP token and anonymous callers are refused (UNAUTHORIZED) and
// a session's writes get the same-origin check as every other write — all by `os`. The caller is
// `selfOf(context).caller`: the session's own user and session id, never input. The staff-only
// launcher rule and the grant audit live in the lib functions (src/lib/apps.ts, src/lib/grants.ts).
import { ORPCError } from "@orpc/server";
import { meOf } from "../../lib/auth/access";
import { updateOwnName } from "../../lib/account/account";
import { exportOwnData, listOwnSignIns } from "../../lib/account/account-data";
import {
  disconnectMethod,
  listMethods,
  startConnect,
  useMethodAddress,
} from "../../lib/account/account-methods";
import { isAccountRefusal } from "../../lib/account/account-refusal";
import type { AccountRefusalStatus } from "../../lib/account/account-refusal";
import { listLauncherApps } from "../../lib/admin/apps";
import { confirmEmailChange, limiterEnv, startEmailChange } from "../../lib/account/email-change";
import type { EmailChangeDeps } from "../../lib/account/email-change";
import { remyIdEnv } from "../../lib/shared/env";
import { listGrants, revokeGrant } from "../../lib/auth/grants";
import { deleteOwnIdentity, sessionSignedInAt } from "../../lib/account/identity-lifecycle";
import { listOwnPasskeys, removeOwnPasskey, renameOwnPasskey } from "../../lib/auth/passkeys";
import { listOwnSessions, revokeOtherOwnSessions, revokeOwnSession } from "../../lib/auth/sessions";
import { staffCheck } from "../../lib/admin/staff";
import { setUserLocale } from "../../lib/account/user-locale";
import type { AccountAuthPort } from "../account-auth";
import { lifecycleDeps } from "../lifecycle";
import { os, runAdminAsync, selfOf } from "../rpc";
import type { RpcContext, SelfScope } from "../rpc";

/** This request's account linking (src/app/account-auth.ts); only /api/rpc sessions have it. */
function accountPort(context: RpcContext): AccountAuthPort {
  if (!context.account) {
    throw new ORPCError("INTERNAL_SERVER_ERROR", {
      message: "This transport can't connect sign-in methods; use /account.",
    });
  }
  return context.account;
}

const REFUSAL_CODE: Record<AccountRefusalStatus, string> = {
  400: "BAD_REQUEST",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  429: "TOO_MANY_REQUESTS",
};

/**
 * Runs an account change: a refusal the person should read in their language (src/lib/
 * account-refusal.ts) becomes an oRPC error carrying `data.reason`; AdminError as runAdminAsync.
 */
async function runAccountChange<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await runAdminAsync(fn);
  } catch (error) {
    if (isAccountRefusal(error)) {
      throw new ORPCError(REFUSAL_CODE[error.status], {
        message: error.message,
        data: { reason: error.reason },
      });
    }
    throw error;
  }
}

/** What changing the address by code needs: the lifecycle deps, Better Auth and the limiters. */
function emailChangeDeps(
  context: Parameters<typeof lifecycleDeps>[0],
  self: SelfScope,
): EmailChangeDeps {
  return {
    ...lifecycleDeps(context, self),
    changer: accountPort(context),
    limiters: limiterEnv(context.env),
  };
}

/** Providers on offer; none when the transport has no linking (the list still shows the links). */
async function offered(context: RpcContext): Promise<ReadonlyArray<string>> {
  return context.account ? context.account.providers() : [];
}

export const accountRouter = {
  me: os.account.me.handler(({ context }) =>
    meOf(context.credential, staffCheck(remyIdEnv(context.env))),
  ),
  profile: {
    update: os.account.profile.update.handler(({ context, input }) => {
      const { caller } = selfOf(context);
      return runAdminAsync(() => updateOwnName(caller.userId, input.name));
    }),
  },
  /** The caller's language (src/lib/user-locale.ts): the `locale` claim apps get. */
  setLocale: os.account.setLocale.handler(async ({ context, input }) => {
    const { caller } = selfOf(context);
    await setUserLocale(caller.userId, input.locale);
    return { ok: true as const, locale: input.locale };
  }),
  apps: os.account.apps.handler(async ({ context }) => {
    const { caller } = selfOf(context);
    const isStaff = await staffCheck(remyIdEnv(context.env))(caller.email);
    return { apps: await listLauncherApps({ isStaff }) };
  }),
  grants: {
    list: os.account.grants.list.handler(async ({ context }) => {
      const { caller } = selfOf(context);
      return { grants: await listGrants(caller.userId) };
    }),
    revoke: os.account.grants.revoke.handler(({ context, input }) => {
      const { caller, meta } = selfOf(context);
      return revokeGrant(caller.userId, caller.email, input.clientId, meta, context.audit);
    }),
  },
  sessions: {
    list: os.account.sessions.list.handler(async ({ context }) => {
      const { caller } = selfOf(context);
      return { sessions: await listOwnSessions(caller.userId, caller.sessionId) };
    }),
    revoke: os.account.sessions.revoke.handler(({ context, input }) => {
      const { caller } = selfOf(context);
      return runAdminAsync(() =>
        revokeOwnSession(caller.userId, caller.sessionId, input.sessionId),
      );
    }),
    revokeOthers: os.account.sessions.revokeOthers.handler(({ context }) => {
      const { caller } = selfOf(context);
      return revokeOtherOwnSessions(caller.userId, caller.sessionId);
    }),
  },
  methods: {
    list: os.account.methods.list.handler(async ({ context }) => {
      const { caller } = selfOf(context);
      return runAdminAsync(async () =>
        listMethods(remyIdEnv(context.env), {
          userId: caller.userId,
          sessionCreatedAt: await sessionSignedInAt(caller.userId, caller.sessionId),
          offered: await offered(context),
        }),
      );
    }),
    connect: os.account.methods.connect.handler(({ context, input }) => {
      const { caller } = selfOf(context);
      const port = accountPort(context);
      return runAdminAsync(async () =>
        startConnect({
          userId: caller.userId,
          provider: input.provider,
          offered: await port.providers(),
          starter: port,
          sessionCreatedAt: await sessionSignedInAt(caller.userId, caller.sessionId),
        }),
      );
    }),
    disconnect: os.account.methods.disconnect.handler(({ context, input }) => {
      const { caller, meta } = selfOf(context);
      return runAdminAsync(async () =>
        disconnectMethod(
          {
            env: remyIdEnv(context.env),
            meta,
            audit: context.audit,
            requestUrl: context.request?.url ?? null,
          },
          {
            userId: caller.userId,
            methodId: input.methodId,
            sessionCreatedAt: await sessionSignedInAt(caller.userId, caller.sessionId),
          },
        ),
      );
    }),
  },
  email: {
    use: os.account.email.use.handler(({ context, input }) => {
      const self = selfOf(context);
      return runAdminAsync(async () =>
        useMethodAddress(lifecycleDeps(context, self), {
          userId: self.caller.userId,
          methodId: input.methodId,
          sessionCreatedAt: await sessionSignedInAt(self.caller.userId, self.caller.sessionId),
        }),
      );
    }),
    /** A new address by code (src/lib/email-change.ts). */
    change: {
      start: os.account.email.change.start.handler(({ context, input }) => {
        const self = selfOf(context);
        return runAccountChange(async () =>
          startEmailChange(emailChangeDeps(context, self), {
            userId: self.caller.userId,
            email: input.email,
            sessionCreatedAt: await sessionSignedInAt(self.caller.userId, self.caller.sessionId),
          }),
        );
      }),
      confirm: os.account.email.change.confirm.handler(({ context, input }) => {
        const self = selfOf(context);
        return runAccountChange(async () =>
          confirmEmailChange(emailChangeDeps(context, self), {
            userId: self.caller.userId,
            email: input.email,
            code: input.code,
            sessionCreatedAt: await sessionSignedInAt(self.caller.userId, self.caller.sessionId),
          }),
        );
      }),
    },
  },
  /** The caller's passkeys (src/lib/passkeys.ts); adding one is Better Auth's ceremony. */
  passkeys: {
    list: os.account.passkeys.list.handler(({ context }) => {
      const { caller } = selfOf(context);
      return runAccountChange(async () =>
        listOwnPasskeys({
          userId: caller.userId,
          sessionCreatedAt: await sessionSignedInAt(caller.userId, caller.sessionId),
        }),
      );
    }),
    rename: os.account.passkeys.rename.handler(({ context, input }) => {
      const { caller, meta } = selfOf(context);
      return runAccountChange(() =>
        renameOwnPasskey(
          { env: remyIdEnv(context.env), meta, audit: context.audit },
          { userId: caller.userId, passkeyId: input.passkeyId, name: input.name },
        ),
      );
    }),
    remove: os.account.passkeys.remove.handler(({ context, input }) => {
      const { caller, meta } = selfOf(context);
      return runAccountChange(async () =>
        removeOwnPasskey(
          { env: remyIdEnv(context.env), meta, audit: context.audit },
          {
            userId: caller.userId,
            passkeyId: input.passkeyId,
            sessionCreatedAt: await sessionSignedInAt(caller.userId, caller.sessionId),
          },
        ),
      );
    }),
  },
  /** The caller's sign-in history from the audit log (src/lib/account-data.ts), paged. */
  signIns: {
    list: os.account.signIns.list.handler(({ context, input }) => {
      const { caller } = selfOf(context);
      return runAdminAsync(() => listOwnSignIns(caller.userId, input));
    }),
  },
  /** "Download my data" (src/lib/account-data.ts): the caller's own data, each growing list capped. */
  export: os.account.export.handler(({ context }) => {
    const { caller } = selfOf(context);
    return runAdminAsync(() => exportOwnData(caller));
  }),
  /** "Delete my Remy ID" (src/lib/identity-lifecycle.ts): typed email, recent sign-in, apps told. */
  delete: os.account.delete.handler(({ context, input }) => {
    const self = selfOf(context);
    const { caller } = self;
    return runAdminAsync(async () =>
      deleteOwnIdentity(lifecycleDeps(context, self), {
        userId: caller.userId,
        confirm: input.confirm,
        sessionCreatedAt: await sessionSignedInAt(caller.userId, caller.sessionId),
      }),
    );
  }),
};
