// Shared oRPC building blocks for admin procedures (clients, users, audit, keys).
// `adminOnly` enforces the SAME ADMIN_EMAILS check as the REST routes (src/lib/rest-admin.ts) and the
// MCP door; `sameOrigin` mirrors the REST "Invalid origin" check for mutations.
import { ORPCError, implement } from "@orpc/server";
import { contract } from "../../contract";
import { ADMIN_MESSAGES, isAdminError, isAdminEmail, requireDb } from "../../lib/admin";
import type { AdminErrorStatus, D1DatabaseLike } from "../../lib/admin";
import { extractRequestMeta } from "../../lib/audit";
import type { RequestMeta } from "../../lib/audit";
import { isSameOrigin, remyIdEnv } from "../../lib/rest-admin";

/** Context passed by /api/rpc (with `request`) and /api/mcp (without). */
export interface AdminRpcContext {
  userEmail: string | null;
  env: unknown;
  request?: Request;
}

export const os = implement(contract).$context<AdminRpcContext>();

export interface AdminScope {
  /** Lower-cased admin email, used as the audit actor. */
  email: string;
  db: D1DatabaseLike;
  meta: RequestMeta;
}

export const adminOnly = os.middleware(async ({ context, next }) => {
  const env = remyIdEnv(context.env);
  const email = context.userEmail?.trim().toLowerCase();
  if (!email) {
    throw new ORPCError("UNAUTHORIZED", { message: ADMIN_MESSAGES.signInRequired });
  }
  if (!(await isAdminEmail(email, env))) {
    throw new ORPCError("FORBIDDEN", { message: ADMIN_MESSAGES.adminRequired });
  }
  const db = runAdmin(() => requireDb(env));
  const admin: AdminScope = { email, db, meta: extractRequestMeta(context.request ?? null) };
  return next({ context: { admin } });
});

/** Mutations only: reject a browser request whose Origin is another site (same rule as REST). */
export const sameOrigin = os.middleware(async ({ context, next }) => {
  if (context.request && !isSameOrigin(context.request)) {
    throw new ORPCError("FORBIDDEN", { message: ADMIN_MESSAGES.invalidOrigin });
  }
  return next();
});

const ORPC_CODE: Record<AdminErrorStatus, string> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  500: "INTERNAL_SERVER_ERROR",
};

/** AdminError (400/404/...) → the matching ORPCError; anything else is rethrown unchanged. */
function rethrowAsOrpc(error: unknown): never {
  if (isAdminError(error)) {
    throw new ORPCError(ORPC_CODE[error.adminStatus], { message: error.message });
  }
  throw error;
}

/** Runs synchronous domain code, converting AdminError into ORPCError. */
export function runAdmin<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    return rethrowAsOrpc(error);
  }
}

/** Runs async domain code, converting AdminError into ORPCError. */
export async function runAdminAsync<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    return rethrowAsOrpc(error);
  }
}
