# AGENTS.md — remy-id

Minimal shared OpenID Connect / OAuth 2.1 identity provider for Remy apps, following the **`remy-remotion`** pattern (**Cloudflare Workers + [Void](https://void.cloud)** + `fnox` + `mise` + `package.json` scripts).

## Core Rules

- **Identity only.** Never put ReBAC, org hierarchies, team roles, or app-specific business logic in `remy-id`.
- **Never copy the old `remy-auth` prototype.** Keep this repo single-purpose and tiny (3 screens: `/sign-in`, `/consent`, `/account`).
- **Every command is a `package.json` script.** Run everything via `bun run <script>`.
- **Secrets come through `fnox exec --`** from NodeWarden (`Projects/remy-id` and `Shared`). Never commit `.env` or `.dev.vars`.
- **Deploy straight to Cloudflare** (`bun run deploy` → `void deploy --platform cloudflare`).
- **Email sender carries the service name:** `remy-id@ubuntusoftware.net` (because `ubuntusoftware.net` shares mail across services).
- **Use `@better-auth/oauth-provider` + `jwt({ disableSettingJwtHeader: true })`** with `disabledPaths: ["/token"]` (never the deprecated `oidcProvider` plugin removed in Better Auth 1.7).
- **Service-to-service calls** (e.g., `remy-workforce` → `wingpost` / `hermoso`) use scoped API tokens via `fnox`, not user browser sessions.
