// Local dev only: `bun run fake:providers` (cli/fake-providers.ts) runs a fake Apple and a fake Google
// on 127.0.0.1 and registers itself in the LOCAL D1 (runtime_setting DEV_PROVIDERS_KEY, through the
// Local Explorer, like `bun run db:seed`). A local Remy ID then sends what it would send to
// appleid.apple.com and Google's key set to the fake, and uses the fake's Apple key, so the
// token-exchange grant runs end to end on a laptop (plans/mobile-sign-in.md, "The fakes").
//
// The Worker honours the row only on a local Remy ID (http://localhost or 127.0.0.1, the dev
// server): a deployed Worker ignores it, and setup.status / `bun run doctor` warn if one is there.
import { z } from "zod";
import { isLocalRemyId } from "./admin";
import type { D1DatabaseLike } from "./admin";
import type { AppleSettings } from "./apple";
import type { ProviderFetch } from "./provider-id-token";

export const DEV_PROVIDERS_KEY = "dev.fake_providers";
/** What setup.status and the doctor say when a deployed Remy ID's D1 holds the dev-only row. */
export const DEV_PROVIDERS_STRAY = `D1 holds the local fake-providers setting (runtime_setting ${DEV_PROVIDERS_KEY}); this Remy ID ignores it, but it belongs only in a local D1: delete that row.`;

const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

const DevProvidersSchema = z.object({
  /** The fake's origin, e.g. http://127.0.0.1:5176 (loopback only). */
  url: z.string().regex(LOOPBACK_URL),
  /** The fake Apple team's Services ID, Team ID, Key ID and .p8 (a throwaway key). */
  apple: z
    .object({
      servicesId: z.string().min(1),
      teamId: z.string().min(1),
      keyId: z.string().min(1),
      privateKeyPem: z.string().min(1),
    })
    .nullable(),
});

export type DevProviders = z.infer<typeof DevProvidersSchema>;

export function parseDevProviders(value: string | null | undefined): DevProviders | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = DevProvidersSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The stored row, whatever the request (for the production warning). */
export async function storedDevProviders(
  db: D1DatabaseLike | undefined,
): Promise<DevProviders | null> {
  if (!db) {
    return null;
  }
  try {
    const row = await db
      .prepare("SELECT value FROM runtime_setting WHERE key = ?")
      .bind(DEV_PROVIDERS_KEY)
      .first<{ value: string }>();
    return parseDevProviders(row?.value);
  } catch {
    return null;
  }
}

/** The fake providers, when this is a local Remy ID and `bun run fake:providers` registered them. */
export async function devProviders(
  db: D1DatabaseLike | undefined,
  requestUrl: string | null | undefined,
): Promise<DevProviders | null> {
  return isLocalRemyId(requestUrl) ? storedDevProviders(db) : null;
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
