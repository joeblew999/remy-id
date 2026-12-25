// oRPC contexts for every kind of caller (src/lib/access.ts), so tests call procedures the way
// /api/rpc, /api/mcp and the REST face do: `call(router.clients.list, {}, { context: asSession(ADMIN, env) })`.
import type { AccountCaller, RpcContext } from "../src/app/rpc";
import { firstAdminEmail } from "../src/lib/access";
import { remyIdEnv } from "../src/lib/env";
import { REMY_ID_MCP_CLIENT_ID } from "../src/lib/setup-spec";

export function asAnonymous(env: unknown = {}, request?: Request): RpcContext {
  return { credential: { kind: "anonymous" }, env, ...(request ? { request } : null) };
}

export interface SessionOptions {
  userId?: string;
  sessionId?: string;
  name?: string | null;
  emailVerified?: boolean;
  request?: Request;
}

/** A Better Auth browser session for `email` (staff when it is in env.ADMIN_EMAILS). */
export function asSession(
  email: string,
  env: unknown = {},
  options: SessionOptions = {},
): RpcContext {
  return {
    credential: {
      kind: "session",
      user: {
        id: options.userId ?? `user-${email}`,
        email,
        name: options.name ?? null,
        emailVerified: options.emailVerified ?? true,
      },
      sessionId: options.sessionId ?? `session-${email}`,
    },
    env,
    ...(options.request ? { request: options.request } : null),
  };
}

/** The account page's caller as a session context. */
export function asCaller(caller: AccountCaller, env: unknown = {}, request?: Request): RpcContext {
  return asSession(caller.email, env, {
    userId: caller.userId,
    sessionId: caller.sessionId,
    name: caller.name,
    emailVerified: caller.emailVerified,
    request,
  });
}

/** `fnox exec -- bun run …`: signed with BETTER_AUTH_SECRET, acting as the first ADMIN_EMAILS entry. */
export function asSignedCli(env: unknown = {}, request?: Request): RpcContext {
  return {
    credential: { kind: "signed-cli", email: firstAdminEmail(remyIdEnv(env)) },
    env,
    ...(request ? { request } : null),
  };
}

/** An OAuth access token for the MCP connector carrying `scopes`. */
export function asToken(
  email: string,
  scopes: ReadonlyArray<string>,
  env: unknown = {},
  clientId: string = REMY_ID_MCP_CLIENT_ID,
): RpcContext {
  return {
    credential: { kind: "user-token", userId: `user-${email}`, email, clientId, scopes },
    env,
  };
}

/** A person's command-line sign-in (`bun run admin login`): a token for the target's CLI client. */
export function asCliToken(
  email: string,
  env: unknown = {},
  clientId: string = "remy-id-cli",
  request?: Request,
): RpcContext {
  return {
    credential: { kind: "cli-token", userId: `user-${email}`, email, clientId },
    env,
    ...(request ? { request } : null),
  };
}

/** The historical `${ts}.${body}` HMAC on POST /api/clients. */
export function asLegacyHmac(env: unknown = {}): RpcContext {
  return { credential: { kind: "legacy-hmac" }, env };
}

/** A registration credential on POST /api/clients: clients.register of `clientId` only. */
export function asRegistration(
  clientId: string,
  env: unknown = {},
  credentialId: string = `rc_test_${clientId}`,
): RpcContext {
  return { credential: { kind: "registration", credentialId, clientId }, env };
}
