// What every fate read and write runs with (plans/fate-gui.md): the oRPC router, called in-process
// with the request's caller, exactly as the REST face does (src/app/rest-face.ts). So a fate source
// or mutation gets the same `authorize`, scopes, CSRF check, domain code and audit as /api/rpc, the
// CLI and MCP; fate never reads or writes the database itself.
//
// Worker-only (the router reaches void/db): src/fate/server.ts loads this lazily, so the fate Vite
// plugin can import the server module in Node to generate the client.
import { createRouterClient } from "@orpc/server";
import type { RouterClient } from "@orpc/server";
import type { CloudContext } from "void";
import { getAuth } from "void/auth";
import { env } from "void/env";
import { sessionCredential } from "../app/callers";
import { router } from "../app/router";
import type { RpcContext } from "../app/rpc";
import type { SessionRevocationRow, UserDisabledRow, UserEnabledRow } from "./entities";

export type RemyRpc = RouterClient<typeof router>;

/** A write's answer (a procedure's output plus the id fate keys it by). */
export type WriteResultRow = SessionRevocationRow | UserDisabledRow | UserEnabledRow;

export interface FateContext {
  /** The router as this request's caller: every fate source and mutation goes through it. */
  rpc: RemyRpc;
  /** One call per key per request (the user list and its counts share one `users.list`). */
  once: <T>(key: string, load: () => Promise<T>) => Promise<T>;
  /** What this request's writes answered, read back through their sources (procedure results). */
  results: Map<string, WriteResultRow>;
}

/** A fate context over any oRPC caller context (tests pass `asSession(…)` from tests/_callers.ts). */
export function fateContextFor(context: RpcContext): FateContext {
  const memo = new Map<string, Promise<unknown>>();
  return {
    rpc: createRouterClient(router, { context }),
    once<T>(key: string, load: () => Promise<T>): Promise<T> {
      const hit = memo.get(key);
      if (hit) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stored by this same key
        return hit as Promise<T>;
      }
      const pending = load();
      memo.set(key, pending);
      return pending;
    },
    results: new Map(),
  };
}

/**
 * The browser session behind a fate request: the /fate route passes Void's context (its env, and
 * the Better Auth instance that signs the notices identity changes send apps); server rendering
 * (`prefetch` in a page loader) passes none and runs in the page request's own scope.
 */
export function requestFateContext(options: {
  adapterContext?: CloudContext;
  request: Request;
}): FateContext {
  const { adapterContext, request } = options;
  return fateContextFor({
    credential: sessionCredential(),
    env: adapterContext?.env ?? env,
    request,
    ...(adapterContext ? { auth: getAuth(adapterContext) } : null),
  });
}
