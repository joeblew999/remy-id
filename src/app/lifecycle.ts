// What the identity lifecycle procedures (users.disable/enable/delete, account.delete) need from a
// request: the env, the audit meta, a signer for the notices to apps (the request's Better Auth
// key, src/lib/security-events.ts) and waitUntil for the first delivery attempt. The database is
// Void's `db`. Domain logic: src/lib/identity-lifecycle.ts (plans/identity-lifecycle.md).
import { ORPCError } from "@orpc/server";
import { waitUntil } from "void";
import { logger } from "void/log";
import type { AuditNote, RequestMeta } from "../lib/admin/audit";
import { remyIdEnv } from "../lib/shared/env";
import type { LifecycleDeps } from "../lib/account/identity-lifecycle";
import { setSignerFromAuth } from "../lib/auth/security-events";
import type { RpcContext } from "./rpc";

export function lifecycleDeps(
  context: RpcContext & { audit?: AuditNote },
  scope: { meta: RequestMeta },
): LifecycleDeps {
  const { auth } = context;
  return {
    env: remyIdEnv(context.env),
    meta: scope.meta,
    audit: context.audit,
    requestUrl: context.request?.url ?? null,
    signer: () => {
      if (!auth) {
        throw new ORPCError("INTERNAL_SERVER_ERROR", {
          message: "This transport can't sign notices to apps; use the Web admin or the CLI.",
        });
      }
      return setSignerFromAuth(auth);
    },
    defer: (work) => {
      // Caught here, so Void's own "waitUntil() work failed" line isn't logged as well; this one
      // says which work failed. The cron (src/crons/security-events.ts) retries what it leaves.
      waitUntil(
        work.catch((error: unknown) => {
          logger.error("remy-id: first delivery attempt failed; the cron retries it", { error });
        }),
      );
    },
  };
}
