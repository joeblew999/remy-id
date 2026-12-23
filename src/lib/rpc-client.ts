// Typed oRPC client for remy-id: browser admin & setup UI, the admin CLI (cli/admin.ts), the setup
// CLI (cli/setup.ts) and smoke checks.
// Note: @orpc/client@2.0.0-beta.55 splits `origin` and path-only `url` (`StandardUrl` starting with `/`).
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { ContractRouterClient } from "@orpc/contract";
import type { Contract } from "../contract";
import { signAdminRequest } from "./admin-signature";

export interface RpcClientOptions {
  /** Extra request headers, e.g. the CLI's session `cookie` (browsers send cookies themselves). */
  headers?: Record<string, string>;
  /**
   * CLI only, never in a browser: BETTER_AUTH_SECRET from fnox. Each request is signed with it
   * (src/lib/admin-signature.ts) and runs as the first ADMIN_EMAILS entry.
   */
  signWith?: string;
}

function signingFetch(secret: string) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    const body = typeof init.body === "string" ? init.body : "";
    const method = init.method ?? "GET";
    const signed = await signAdminRequest(secret, method, new URL(url).pathname, body);
    const headers = new Headers(init.headers);
    for (const [key, value] of Object.entries(signed)) {
      headers.set(key, value);
    }
    return fetch(url, { ...init, headers });
  };
}

export function createRpcClient(
  baseUrl?: string,
  options: RpcClientOptions = {},
): ContractRouterClient<Contract> {
  const origin =
    baseUrl ??
    (typeof window !== "undefined" ? window.location.origin : "https://remy-id.ubuntusoftware.net");
  const link = new RPCLink({
    origin,
    url: "/api/rpc",
    ...(options.headers ? { headers: options.headers } : null),
    ...(options.signWith ? { fetch: signingFetch(options.signWith) } : null),
  });
  return createORPCClient(link);
}

export const rpc = createRpcClient();
