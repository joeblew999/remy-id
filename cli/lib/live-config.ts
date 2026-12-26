// A deployment's public config (oRPC `public.config`: Turnstile site key, email codes on/off,
// Google/Apple sign-in) for the CLI's live checks: `bun run smoke`, the Google and Apple wizards
// and the Turnstile checks.
import type { PublicConfig } from "../../server/contract/public";
import { createRpcClient } from "../../server/lib/shared/rpc-client";
import { rpcErrorMessage } from "../../server/lib/shared/rpc-errors";

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type LiveConfig = { ok: true; config: PublicConfig } | { ok: false; problem: string };

/** Reads `origin`'s public config; never throws (unreachable or odd answers are `ok: false`). */
export async function readLiveConfig(
  origin: string,
  send: FetchLike = (url, init) => fetch(url, init),
): Promise<LiveConfig> {
  const timed: FetchLike = (url, init) =>
    send(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(10_000) });
  try {
    const config = await createRpcClient(origin, { fetch: timed }).public.config({});
    return { ok: true, config };
  } catch (error) {
    return { ok: false, problem: rpcErrorMessage(error, `${origin} did not answer`) };
  }
}
