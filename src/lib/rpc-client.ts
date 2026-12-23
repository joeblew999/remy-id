// Typed oRPC browser client for remy-id admin & setup UI.
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { ContractRouterClient } from "@orpc/contract";
import type { Contract } from "../contract";

export function createRpcClient(baseUrl?: string): ContractRouterClient<Contract> {
  const origin =
    baseUrl ??
    (typeof window !== "undefined" ? window.location.origin : "https://remy-id.ubuntusoftware.net");
  const link = new RPCLink({
    url: new URL("/api/rpc", origin),
  });
  return createORPCClient(link);
}

export const rpc = createRpcClient();
