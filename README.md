# remy-id

Minimal shared **OpenID Connect / OAuth 2.1 identity provider** for Remy apps, built on **Cloudflare Workers + [Void](https://void.cloud)** with **Better Auth** (`@better-auth/oauth-provider` + `jwt()` + `emailOTP()`).

**Identity only:** answers *who is this person?* (`sub`, `email`, `email_verified`, `name`). Every app keeps its own permissions (`remy-sport` keeps its ReBAC; `remy-workforce` keeps `ADMIN` / `CITY_LEAD` / `SCOUT` / `ADS_MANAGER`).

## Planned Addresses

| Environment | Address |
| --- | --- |
| Production | `remy-id.gedw99.workers.dev` (or `id.remy.ubuntusoftware.net`) |
| Email sender | `remy-id@ubuntusoftware.net` |

## Commands

| Command | What it does |
| --- | --- |
| `mise install && bun install` | Install toolchain and dependencies (`void prepare`) |
| `bun run dev` | Run local dev server via `fnox exec -- vp dev` |
| `bun run check` | Typecheck, lint, format, and test |
| `bun run db:generate` | Generate D1 migrations |
| `bun run email:status` | Check Cloudflare Email Sending status |
| `bun run deploy` | Connect and deploy straight to Cloudflare |

## Where Things Go

- [`AGENTS.md`](AGENTS.md) — Repo rules and `remy-remotion` conventions.
- [`plans/README.md`](plans/README.md) — Ordered setup and rollout plan.
- `src/auth.ts` — Better Auth server config (`emailOTP`, `jwt`, `oauthProvider`).
- `src/lib/auth-client.ts` — Browser client config (`oauthProviderClient`).
