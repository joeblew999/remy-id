// Every Worker secret and var Remy ID reads (Void's guide/env-vars.md), kept in the instance's secrets
// store and pushed by `bun run setup`. All optional: setup adds and removes them one by one
// (setup.remove), and `void deploy` refuses a required key that is missing. BETTER_AUTH_SECRET stays
// in the secrets store (the signed CLI signs with it), so Void never makes one.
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
  /** Sign in with Apple: the Services ID (web client id), from `bun run setup apple`. */
  APPLE_CLIENT_ID: string().optional(),
  /** Sign in with Apple: the Apple Developer team id. */
  APPLE_TEAM_ID: string().optional(),
  /** Sign in with Apple: the key id of the .p8 key. */
  APPLE_KEY_ID: string().optional(),
  /** Sign in with Apple: the .p8 private key (PEM). */
  APPLE_PRIVATE_KEY: string().optional(),
  /** "on" lets the published test identities sign in on production (plans/remy-sport-on-remy-id.md N2). */
  TEST_SIGN_IN: string().optional(),
  /**
   * Cloudflare Access in front of Admin (`bun run setup access`, src/lib/admin-access.ts): the
   * team domain (`https://<team>.cloudflareaccess.com`). The Access check runs only once this and
   * ACCESS_AUD are both set.
   */
  ACCESS_TEAM_DOMAIN: string().optional(),
  /** The target's Access application audience (AUD) tag. */
  ACCESS_AUD: string().optional(),
  /** The client id of the target's CLI service token (`<worker>-cli`). */
  ACCESS_CLI_CLIENT_ID: string().optional(),
  /**
   * The alert webhook (`bun run setup alerts`, src/lib/alert-webhook-spec.ts): where the health
   * job's alerts also go (https), beside the staff email.
   */
  ALERT_WEBHOOK_URL: string().optional(),
  /** The HMAC-SHA256 key alerts to ALERT_WEBHOOK_URL are signed with. */
  ALERT_WEBHOOK_SECRET: string().optional(),
});
