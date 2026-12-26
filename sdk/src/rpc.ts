/**
 * Typed oRPC client factory for Remy apps (Web + Mobile).
 *
 * - Web (Void page): `createRemyRpcClient<typeof contract>()` — sends HttpOnly session cookies.
 * - Mobile (Capacitor): `createRemyRpcClient<typeof contract>({ origin, auth: remyId })` — attaches
 *   `Authorization: Bearer <access_token>` and transparently refreshes once on 401.
 */
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { AnyContractRouter, ContractRouterClient } from "@orpc/contract";
import type { RemyId } from "./index.js";

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface RemyRpcClientOptions {
  /** Backend origin (e.g. `https://my-app.workers.dev`). Defaults to `window.location.origin`. */
  origin?: string;
  /** Path-only oRPC prefix starting with `/`. Defaults to `"/api/rpc"`. */
  url?: `/${string}`;
  /**
   * Mobile / native Remy ID client (`createRemyId()` from `@joeblew999/remy-id-client/capacitor`).
   * When set, every RPC call carries `Authorization: Bearer <access_token>` and retries once with
   * `forceRefresh: true` if the server returns 401.
   */
  auth?: Pick<RemyId, "accessToken">;
  /** Extra static headers sent on every request. */
  headers?: Record<string, string>;
  /** Tests: custom fetch implementation. */
  fetch?: FetchLike;
}

function bearerFetch(auth: Pick<RemyId, "accessToken">, send: FetchLike): FetchLike {
  return async (url: string, init: RequestInit): Promise<Response> => {
    const attempt = (token: string | null) => {
      const headers = new Headers(init.headers);
      if (token) {
        headers.set("authorization", `Bearer ${token}`);
      }
      return send(url, { ...init, headers });
    };
    const first = await auth.accessToken().catch(() => null);
    const res = await attempt(first);
    if (res.status !== 401 || !first) {
      return res;
    }
    const refreshed = await auth.accessToken({ forceRefresh: true }).catch(() => null);
    return refreshed && refreshed !== first ? attempt(refreshed) : res;
  };
}

export function createRemyRpcClient<TContract extends AnyContractRouter>(
  options: RemyRpcClientOptions = {},
): ContractRouterClient<TContract> {
  const origin =
    options.origin ??
    (typeof window !== "undefined" ? window.location.origin : "https://remy-app.invalid");
  const baseFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const link = new RPCLink({
    origin,
    url: options.url ?? "/api/rpc",
    ...(options.headers ? { headers: options.headers } : null),
    fetch: options.auth ? bearerFetch(options.auth, baseFetch) : baseFetch,
  });
  return createORPCClient(link);
}
