// Public runtime config for auth screens (e.g., optional Turnstile site key).
import { defineHandler } from "void";

interface TurnstileEnv {
  TURNSTILE_SITE_KEY?: string;
}

export const GET = defineHandler(async (c) => {
  const env = c.env as unknown as TurnstileEnv;
  let siteKey = env.TURNSTILE_SITE_KEY?.trim() || "";
  if (!siteKey) {
    try {
      const { env: voidEnv } = await import("void/env");
      siteKey = (voidEnv as unknown as TurnstileEnv).TURNSTILE_SITE_KEY?.trim() || "";
    } catch {
      // Optional secret; ignore when absent.
    }
  }
  return Response.json({
    turnstileSiteKey: siteKey || null,
  });
});
