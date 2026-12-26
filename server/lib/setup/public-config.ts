// The public runtime config the auth screens need (oRPC `public.config`). Its shape is in the contract (src/contract/public.ts).
import type { ServedPublicConfig } from "../../contract/public";
import { readAppleSettings } from "../auth/apple-protocol";
import { EMAIL_OTP_CACHE_KEY, cachedSetting } from "../shared/public-cache";
import { isEmailOtpEnabled } from "./settings";
import { readStringProp } from "./setup-spec";

/**
 * Optional Turnstile site key, whether 6-digit email codes are on (an admin can turn them off:
 * setup.remove "email-otp"; read through KV, src/lib/public-cache.ts), and which social sign-ins are
 * configured. Never a secret value.
 */
export async function readPublicConfig(env: unknown): Promise<ServedPublicConfig> {
  const siteKey = readStringProp(env, "TURNSTILE_SITE_KEY");
  return {
    turnstileSiteKey: siteKey || null,
    emailOtpEnabled: await cachedSetting(EMAIL_OTP_CACHE_KEY, isEmailOtpEnabled),
    googleEnabled: Boolean(
      readStringProp(env, "GOOGLE_CLIENT_ID") && readStringProp(env, "GOOGLE_CLIENT_SECRET"),
    ),
    // The same four values src/auth.ts needs to offer Apple at all (src/lib/apple-protocol.ts).
    appleEnabled: readAppleSettings(env) !== null,
  };
}
