// The local fake providers' row (runtime_setting DEV_PROVIDERS_KEY): its key, its shape and the
// warning, with no database code, so `bun run fake:providers` (cli/fake-providers.ts) can write the
// row without loading the Worker's modules (plans/typed-data.md). The Worker reads it in
// src/lib/dev-providers.ts.
import { z } from "zod";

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
