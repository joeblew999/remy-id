# remy-id — Ordered Build & Rollout Plan

## Done

- [x] Scaffold `remy-id` with Void + `mise` + `fnox` + `package.json` (`remy-remotion` pattern).
- [x] Install `better-auth@1.7.31`, `@better-auth/oauth-provider@1.7.31`, and `oxc-transform-react`.
- [x] Wire `src/auth.ts` (`defineAuth` + `emailOTP` + `jwt` + `oauthProvider`).
- [x] Generate initial 12-table D1 migration (`src/db/migrations/20261222100742_friendly_karen_page.sql`).
- [x] Build minimal screens (`/`, `/sign-in`, `/consent`, `/account`) and verify `bun run build`.
- [x] Add `/health` and admin-only `POST /api/clients` (`adminCreateOAuthClient`, guarded by `ADMIN_EMAILS` + Origin).

## Next

1. **Check email sending:** `bun run email:status` (verify `remy-id@ubuntusoftware.net` is ready on Cloudflare Email Sending).
2. **Set `BETTER_AUTH_SECRET` and `ADMIN_EMAILS`** via NodeWarden / `fnox` (and Cloudflare Secrets on deploy).
3. **Deploy:** `bun run deploy` and verify `/health` and `/.well-known/openid-configuration`.
4. **Register first-party clients** via `POST /api/clients` (signed in as an `ADMIN_EMAILS` user):
   - `remy-workforce` (`workforce.remy.ubuntusoftware.net`) — connect **first**.
   - `remy-remotion` (`remy-remotion.gedw99.workers.dev`)
   - `remy-social` (`social.remy.ubuntusoftware.net`)
   - `remy-sport` (`remy.ubuntusoftware.net`) — connect **last**, mapping `sub` / verified `email` to its existing ReBAC user table.
