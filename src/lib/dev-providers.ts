// Local dev only: `bun run fake:providers` (cli/fake-providers.ts) runs a fake Apple and a fake Google
// on 127.0.0.1 and registers itself in the LOCAL D1 (runtime_setting DEV_PROVIDERS_KEY, through the
// Local Explorer, like `bun run db:seed`). A local Remy ID then sends what it would send to
// appleid.apple.com and Google's key set to the fake, and uses the fake's Apple key, so the
// token-exchange grant runs end to end on a laptop (plans/mobile-sign-in.md, "The fakes").
//
// The Worker honours the row only on a local Remy ID (http://localhost or 127.0.0.1, the dev
// server): a deployed Worker ignores it, and setup.status / `bun run doctor` warn if one is there.
// The row's key and shape live in src/lib/dev-providers-spec.ts (no database code, for the CLI).
import { runtimeSetting } from "@schema";
import { eq } from "void/db";
import { isLocalRemyId } from "./admin";
import { primaryDb } from "./primary-db";
import type { AppleSettings } from "./apple";
import { DEV_PROVIDERS_KEY, parseDevProviders } from "./dev-providers-spec";
import type { DevProviders } from "./dev-providers-spec";
import type { ProviderFetch } from "./provider-id-token";

export { DEV_PROVIDERS_KEY, DEV_PROVIDERS_STRAY, parseDevProviders } from "./dev-providers-spec";
export type { DevProviders } from "./dev-providers-spec";

/** The stored row, whatever the request (for the production warning). */
export async function storedDevProviders(): Promise<DevProviders | null> {
  try {
    // Its own session, never the request's: Better Auth's plugin init (src/lib/dev-social.ts) runs
    // this during Void's auth step, before src/middleware/00.database.ts picks the request's
    // session, and a read on the shared `db` there would open it first ("cannot strengthen").
    const row = await primaryDb()
      .select({ value: runtimeSetting.value })
      .from(runtimeSetting)
      .where(eq(runtimeSetting.key, DEV_PROVIDERS_KEY))
      .get();
    return parseDevProviders(row?.value);
  } catch {
    return null;
  }
}

/** The fake providers, when this is a local Remy ID and `bun run fake:providers` registered them. */
export async function devProviders(
  requestUrl: string | null | undefined,
): Promise<DevProviders | null> {
  return isLocalRemyId(requestUrl) ? storedDevProviders() : null;
}

/** Origins the fake stands in for, and where they live on it. */
const REWRITES: ReadonlyArray<readonly [string, string]> = [
  ["https://appleid.apple.com", "/apple"],
  ["https://www.googleapis.com", "/google"],
];

/** A fetch that sends Apple's and Google's URLs to the fake (anything else goes out unchanged). */
export function devProviderFetch(dev: DevProviders, base: ProviderFetch = fetch): ProviderFetch {
  return (input, init) => {
    for (const [origin, prefix] of REWRITES) {
      if (input === origin || input.startsWith(`${origin}/`)) {
        return base(`${dev.url}${prefix}${input.slice(origin.length)}`, init);
      }
    }
    return base(input, init);
  };
}

/** The fake team's Apple settings, as readAppleSettings would return real ones. */
export function devAppleSettings(dev: DevProviders | null): AppleSettings | null {
  return dev?.apple ?? null;
}
