// Public runtime config for auth screens (optional Turnstile site key and Google sign-in flag).
import { defineHandler } from "void";

interface AuthConfigEnv {
  TURNSTILE_SITE_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}

async function readSecret(env: AuthConfigEnv, key: keyof AuthConfigEnv): Promise<string> {
  const direct = env[key]?.trim();
  if (direct) {
    return direct;
  }
  try {
    const { env: voidEnv } = await import("void/env");
    return ((voidEnv as unknown as AuthConfigEnv)[key] ?? "").trim();
  } catch {
    return "";
  }
}

export const GET = defineHandler(async (c) => {
  const env = c.env as unknown as AuthConfigEnv;
  const [siteKey, googleId, googleSecret] = await Promise.all([
    readSecret(env, "TURNSTILE_SITE_KEY"),
    readSecret(env, "GOOGLE_CLIENT_ID"),
    readSecret(env, "GOOGLE_CLIENT_SECRET"),
  ]);
  return Response.json(
    {
      turnstileSiteKey: siteKey || null,
      googleEnabled: Boolean(googleId && googleSecret),
    },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
});
