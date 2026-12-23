// Public runtime config for auth screens: optional Turnstile site key, whether 6-digit email codes
// are on (an admin can turn them off: setup.remove "email-otp"), and social sign-in flags.
import { defineHandler } from "void";
import { remyIdEnv } from "../../lib/rest-admin";
import { isEmailOtpEnabled } from "../../lib/settings";
import { readStringProp } from "../../lib/setup-spec";

export const GET = defineHandler(async (c) => {
  const siteKey = readStringProp(c.env, "TURNSTILE_SITE_KEY");
  const googleId = readStringProp(c.env, "GOOGLE_CLIENT_ID");
  const googleSecret = readStringProp(c.env, "GOOGLE_CLIENT_SECRET");
  const appleId = readStringProp(c.env, "APPLE_CLIENT_ID");
  const appleSecret = readStringProp(c.env, "APPLE_CLIENT_SECRET");
  return Response.json(
    {
      turnstileSiteKey: siteKey || null,
      emailOtpEnabled: await isEmailOtpEnabled(remyIdEnv(c.env).DB),
      googleEnabled: Boolean(googleId && googleSecret),
      appleEnabled: Boolean(appleId && appleSecret),
    },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
});
