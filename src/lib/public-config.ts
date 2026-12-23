// The public runtime config the auth screens need (oRPC `public.config`, also served at the legacy
// GET /api/config), and the shape the CLI (`bun run smoke`, the Google and Apple setup wizards,
// Turnstile) parses it with. Every field is optional in PublicConfigSchema because the CLI also
// reads older deploys that did not report all of them yet (cli/live-config.ts).
import { z } from "zod";
import { readAppleSettings } from "./apple";
import { remyIdEnv } from "./env";
import { isEmailOtpEnabled } from "./settings";
import { readStringProp } from "./setup-spec";

export const PublicConfigSchema = z.object({
  /** Cloudflare Turnstile site key for /sign-in, or null when Turnstile is off. */
  turnstileSiteKey: z.string().nullable().optional(),
  /** Whether 6-digit email codes are on (older deploys do not report it: they always had them on). */
  emailOtpEnabled: z.boolean().optional(),
  googleEnabled: z.boolean().optional(),
  appleEnabled: z.boolean().optional(),
});

export type PublicConfig = z.infer<typeof PublicConfigSchema>;

/** What the current Worker serves: every field present (the `public.config` output). */
export const ServedPublicConfigSchema = PublicConfigSchema.required();
export type ServedPublicConfig = z.infer<typeof ServedPublicConfigSchema>;

/**
 * Optional Turnstile site key, whether 6-digit email codes are on (an admin can turn them off:
 * setup.remove "email-otp"), and which social sign-ins are configured. Never a secret value.
 */
export async function readPublicConfig(env: unknown): Promise<ServedPublicConfig> {
  const siteKey = readStringProp(env, "TURNSTILE_SITE_KEY");
  return {
    turnstileSiteKey: siteKey || null,
    emailOtpEnabled: await isEmailOtpEnabled(remyIdEnv(env).DB),
    googleEnabled: Boolean(
      readStringProp(env, "GOOGLE_CLIENT_ID") && readStringProp(env, "GOOGLE_CLIENT_SECRET"),
    ),
    // The same four values src/auth.ts needs to offer Apple at all (src/lib/apple.ts).
    appleEnabled: readAppleSettings(env) !== null,
  };
}
