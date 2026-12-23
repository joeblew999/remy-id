// Public runtime config for auth screens (optional Turnstile site key and social sign-in flags).
import { defineHandler } from "void";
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
      googleEnabled: Boolean(googleId && googleSecret),
      appleEnabled: Boolean(appleId && appleSecret),
    },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
});
