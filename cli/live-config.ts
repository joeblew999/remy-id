// A deployment's public config (oRPC `public.config`: Turnstile site key, email codes on/off,
// Google/Apple sign-in) for the CLI's live checks: `bun run smoke`, the Google and Apple wizards
// and the Turnstile checks. Deploys from before `public.config` existed answer 404 for it; then
// this falls back to their GET /api/config, until the legacy REST face goes (plans/scopes.md
// step 12). The one CLI file allowed to name that route (tests/unity.test.ts).
import { PublicConfigSchema } from "../src/lib/public-config";
import type { PublicConfig } from "../src/lib/public-config";
import { createRpcClient } from "../src/lib/rpc-client";
import { rpcErrorMessage } from "../src/lib/rpc-errors";

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type LiveConfig =
  | { ok: true; config: PublicConfig; via: "rpc" | "legacy" }
  | { ok: false; problem: string };

/** 404 from the oRPC transport: the procedure (or /api/rpc itself) isn't on that deploy. */
function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  if ("code" in error && error.code === "NOT_FOUND") {
    return true;
  }
  return (
    "response" in error &&
    typeof error.response === "object" &&
    error.response !== null &&
    "status" in error.response &&
    error.response.status === 404
  );
}

/** Reads `origin`'s public config; never throws (unreachable or odd answers are `ok: false`). */
export async function readLiveConfig(
  origin: string,
  send: FetchLike = (url, init) => fetch(url, init),
): Promise<LiveConfig> {
  const timed: FetchLike = (url, init) =>
    send(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(10_000) });
  try {
    const config = await createRpcClient(origin, { fetch: timed }).public.config({});
    return { ok: true, config, via: "rpc" };
  } catch (error) {
    if (!isNotFound(error)) {
      return { ok: false, problem: rpcErrorMessage(error, `${origin} did not answer`) };
    }
  }
  try {
    const res = await timed(`${origin}/api/config`, { method: "GET" });
    if (!res.ok) {
      return { ok: false, problem: `${origin}/api/config answered HTTP ${res.status}` };
    }
    const parsed = PublicConfigSchema.safeParse(await res.json());
    return parsed.success
      ? { ok: true, config: parsed.data, via: "legacy" }
      : { ok: false, problem: `${origin}/api/config answered with an unexpected body` };
  } catch {
    return { ok: false, problem: `${origin} did not answer` };
  }
}
