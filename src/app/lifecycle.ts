// What the identity lifecycle procedures (users.disable/enable/delete, account.delete) need from a
// request: the database, the env, the audit meta, a signer for the notices to apps (the request's
// Better Auth key, src/lib/security-events.ts) and waitUntil for the first delivery attempt.
// Domain logic: src/lib/identity-lifecycle.ts (plans/identity-lifecycle.md).
import { ORPCError } from "@orpc/server";
import { waitUntil } from "void";
import type { D1DatabaseLike } from "../lib/admin";
import type { RequestMeta } from "../lib/audit";
import { remyIdEnv } from "../lib/env";
import type { LifecycleDeps } from "../lib/identity-lifecycle";
import { setSignerFromAuth } from "../lib/security-events";
import type { RpcContext } from "./rpc";

export function lifecycleDeps(
  context: RpcContext,
  scope: { db: D1DatabaseLike; meta: RequestMeta },
): LifecycleDeps {
  const { auth } = context;
  return {
    db: scope.db,
    env: remyIdEnv(context.env),
    meta: scope.meta,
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
      // The cron (src/crons/security-events.ts) retries whatever this first attempt leaves.
      waitUntil(
        work.catch((error: unknown) => {
          // oxlint-disable-next-line no-console
          console.error("remy-id: first delivery attempt failed", error);
        }),
      );
    },
  };
}
