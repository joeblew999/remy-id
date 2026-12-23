// Worker secrets for remy-id, managed via NodeWarden/fnox and pushed with `bun run setup:secrets`.
import { defineEnv, string } from "void/env";

export default defineEnv({
  /** Better Auth signing secret (32+ random bytes). */
  BETTER_AUTH_SECRET: string().optional(),
  /** Comma-separated allowlist of admin emails allowed to call POST /api/clients. */
  ADMIN_EMAILS: string().optional(),
  /** Optional Cloudflare Turnstile public site key for /sign-in bot protection. */
  TURNSTILE_SITE_KEY: string().optional(),
  /** Optional Cloudflare Turnstile secret key verified server-side on OTP send. */
  TURNSTILE_SECRET_KEY: string().optional(),
  /** Optional Google OAuth client ID for upstream "Sign in with Google". */
  GOOGLE_CLIENT_ID: string().optional(),
  /** Optional Google OAuth client secret for upstream "Sign in with Google". */
  GOOGLE_CLIENT_SECRET: string().optional(),
});
