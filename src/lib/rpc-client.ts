// Typed oRPC browser client for remy-id admin & setup UI.
// Note: @orpc/client@2.0.0-beta.55 splits `origin` and path-only `url` (`StandardUrl` starting with `/`).
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { ContractRouterClient } from "@orpc/contract";
import type { Contract } from "../contract";

export function createRpcClient(baseUrl?: string): ContractRouterClient<Contract> {
  const origin =
    baseUrl ??
    (typeof window !== "undefined" ? window.location.origin : "https://remy-id.ubuntusoftware.net");
  const link = new RPCLink({
    origin,
    url: "/api/rpc",
  });
  return createORPCClient(link);
}

export const rpc = createRpcClient();
