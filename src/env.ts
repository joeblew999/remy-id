// Worker secrets for remy-id, managed via NodeWarden/fnox and pushed with `bun run setup:secrets`.
import { defineEnv, string } from "void/env";

export default defineEnv({
  /** Better Auth signing secret (32+ random bytes). */
  BETTER_AUTH_SECRET: string().optional(),
  /** Comma-separated allowlist of admin emails allowed to call POST /api/clients. */
  ADMIN_EMAILS: string().optional(),
});
