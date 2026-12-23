// Public runtime config for auth screens (optional Turnstile site key and Google sign-in flag).
import { defineHandler } from "void";
import { readStringProp } from "../../lib/setup-spec";

async function readSecret(env: unknown, key: string): Promise<string> {
  const direct = readStringProp(env, key);
  if (direct) {
    return direct;
  }
  try {
    const { env: voidEnv } = await import("void/env");
    return readStringProp(voidEnv, key);
  } catch {
    return "";
  }
}

export const GET = defineHandler(async (c) => {
  const [siteKey, googleId, googleSecret] = await Promise.all([
    readSecret(c.env, "TURNSTILE_SITE_KEY"),
    readSecret(c.env, "GOOGLE_CLIENT_ID"),
    readSecret(c.env, "GOOGLE_CLIENT_SECRET"),
  ]);
  return Response.json(
    {
      turnstileSiteKey: siteKey || null,
      googleEnabled: Boolean(googleId && googleSecret),
    },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
});
