# remy-id — Ordered Build & Rollout Plan

1. **Install dependencies:** `mise install && bun install` (runs `void prepare`).
2. **Generate Better Auth + OAuth Provider schema migration** (`src/db/migrations/`) and verify `bun run db:generate`.
3. **Wire `/api/auth/*` route and OIDC discovery endpoints** (`/.well-known/openid-configuration`, `/.well-known/oauth-authorization-server`).
4. **Build the 3 minimal screens:**
   - `/sign-in` — Email → 6-digit OTP code (`emailOTP`).
   - `/consent` — Approve/deny screen (`authClient.oauth2.consent`).
   - `/account` — Signed-in email, active sessions, **Sign out everywhere**.
5. **Admin client registration route** calling `adminCreateOAuthClient` for first-party apps:
   - `remy-workforce` (`workforce.remy.ubuntusoftware.net`) — connect **first**.
   - `remy-remotion` (`remy-remotion.gedw99.workers.dev`)
   - `remy-social` (`social.remy.ubuntusoftware.net`)
   - `remy-sport` (`remy.ubuntusoftware.net`) — connect **last**, mapping `sub` / verified `email` to its existing ReBAC user table.
6. **Deploy & verify:** `bun run email:status`, `bun run deploy`, verify full OIDC login round-trip with `remy-workforce`.
