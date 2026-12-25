// Typed oRPC client for remy-id: browser admin & setup UI, the admin CLI (cli/admin.ts), the setup
// CLI (cli/setup.ts) and smoke checks.
// Note: @orpc/client@2.0.0-beta.55 splits `origin` and path-only `url` (`StandardUrl` starting with `/`).
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { ContractRouterClient } from "@orpc/contract";
import type { Contract } from "../contract";
import { signAdminRequest } from "./admin-signature";
import { bookmarkFetch, browserBookmarks, memoryBookmarks } from "./db-bookmark";
import type { BookmarkStore } from "./db-bookmark";

export interface RpcClientOptions {
  /** Extra request headers, e.g. the CLI's session `cookie` (browsers send cookies themselves). */
  headers?: Record<string, string>;
  /**
   * CLI only, never in a browser: BETTER_AUTH_SECRET from fnox. Each request is signed with it
   * (src/lib/admin-signature.ts) and runs as the first ADMIN_EMAILS entry.
   */
  signWith?: string;
  /**
   * CLI only: a person's command-line sign-in (`bun run admin login`, cli/sign-in-store.ts). Gives
   * the access token each request carries as a bearer token; asked again with `refresh` true once
   * after Remy ID refuses one (it expired or was revoked), and that request is sent again.
   */
  bearer?: (refresh: boolean) => Promise<string | null>;
  /** Tests: the fetch to send requests with (default: the global fetch). */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /**
   * Where the D1 bookmark is kept between calls (src/lib/db-bookmark.ts): this browser's tabs share
   * one in localStorage; anywhere else (the CLI, tests) it lives as long as the client.
   */
  bookmarks?: BookmarkStore;
  /**
   * The waits before a request no procedure answered is sent again (unansweredByContract): twice,
   * after 1 s and 3 s, by default. Tests pass zeros.
   */
  retryDelaysMs?: ReadonlyArray<number>;
}

/** Sends again after 1 s, then 3 s. */
const RETRY_DELAYS_MS = [1000, 3000] as const;

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

function signingFetch(secret: string, send: FetchLike) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    const body = typeof init.body === "string" ? init.body : "";
    const method = init.method ?? "GET";
    const signed = await signAdminRequest(secret, method, new URL(url).pathname, body);
    const headers = new Headers(init.headers);
    for (const [key, value] of Object.entries(signed)) {
      headers.set(key, value);
    }
    return send(url, { ...init, headers });
  };
}

function bearerFetch(token: (refresh: boolean) => Promise<string | null>, send: FetchLike) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    const attempt = (value: string | null) => {
      const headers = new Headers(init.headers);
      if (value) {
        headers.set("authorization", `Bearer ${value}`);
      }
      return send(url, { ...init, headers });
    };
    const first = await token(false);
    const res = await attempt(first);
    if (res.status !== 401 || !first) {
      return res;
    }
    const again = await token(true);
    return again && again !== first ? attempt(again) : res;
  };
}

/**
 * An answer no procedure gave: a 5xx that isn't oRPC's JSON. Cloudflare's edge in the first minutes
 * of a new Worker or domain, or the Worker refusing before the contract runs (no BETTER_AUTH_SECRET
 * yet), answers with an HTML page; a procedure that fails answers JSON. Nothing ran, so the request
 * can be sent again, signed again, whatever it was.
 */
export function unansweredByContract(res: Response): boolean {
  return res.status >= 500 && !(res.headers.get("content-type") ?? "").includes("json");
}

function retryUnanswered(send: FetchLike, delays: ReadonlyArray<number>): FetchLike {
  return async (url: string, init: RequestInit): Promise<Response> => {
    // Only a body that can be sent twice (oRPC sends JSON text).
    const resendable =
      init.body === undefined || init.body === null || typeof init.body === "string";
    const attempt = async (left: ReadonlyArray<number>): Promise<Response> => {
      const res = await send(url, init);
      const [wait, ...rest] = left;
      if (wait === undefined || !resendable || !unansweredByContract(res)) {
        return res;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, wait);
      });
      return attempt(rest);
    };
    return attempt(delays);
  };
}

export function createRpcClient(
  baseUrl?: string,
  options: RpcClientOptions = {},
): ContractRouterClient<Contract> {
  // Without a base URL: the page's own origin. Server rendering imports the pages (and `rpc` below)
  // but never calls it there (pages call rpc from the browser), so off the browser it gets a name
  // that can't resolve (RFC 2606 .invalid), never a real Remy ID's address.
  const origin =
    baseUrl ?? (typeof window !== "undefined" ? window.location.origin : "https://remy-id.invalid");
  const bookmarks =
    options.bookmarks ??
    (typeof localStorage !== "undefined" ? browserBookmarks(origin) : memoryBookmarks());
  const send = bookmarkFetch(bookmarks, options.fetch ?? ((url, init) => fetch(url, init)));
  const link = new RPCLink({
    origin,
    url: "/api/rpc",
    ...(options.headers ? { headers: options.headers } : null),
    // Outermost, so a request sent again is signed again (and carries a fresh token).
    fetch: retryUnanswered(
      options.signWith
        ? signingFetch(options.signWith, send)
        : options.bearer
          ? bearerFetch(options.bearer, send)
          : send,
      options.retryDelaysMs ?? RETRY_DELAYS_MS,
    ),
  });
  return createORPCClient(link);
}

export const rpc = createRpcClient();
