# remy-id

Minimal shared **OpenID Connect / OAuth 2.1 identity provider** for Remy apps, built on **Cloudflare Workers + [Void](https://void.cloud)** with **Better Auth** (`@better-auth/oauth-provider` + `jwt()` + `emailOTP()`).

**Identity only:** answers _who is this person?_ (`sub`, `email`, `email_verified`, `name`). Every app keeps its own permissions (`remy-sport` keeps its ReBAC; `remy-workforce` keeps `ADMIN` / `CITY_LEAD` / `SCOUT` / `ADS_MANAGER`).

## Live Addresses

| Environment  | Address                                       |
| ------------ | --------------------------------------------- |
| Production   | `https://remy-id.ubuntusoftware.net`          |
| Workers URL  | `https://remy-id.gedw99.workers.dev`          |
| OIDC Issuer  | `https://remy-id.ubuntusoftware.net/api/auth` |
| Email sender | `remy-id@ubuntusoftware.net`                  |

## Commands

| Command                       | What it does                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| `mise install && bun install` | Install toolchain and dependencies (`void prepare`)                                                     |
| `bun run dev`                 | Run local dev server via `fnox exec -- vp dev`                                                          |
| `bun run check`               | Typecheck, lint, format, and test                                                                       |
| `bun run db:generate`         | Generate D1 migrations                                                                                  |
| `bun run setup:secrets`       | Ensure `BETTER_AUTH_SECRET` and `ADMIN_EMAILS` are in NodeWarden and on the Worker                      |
| `bun run setup:turnstile`     | Configure Cloudflare Turnstile keys for `/sign-in`                                                      |
| `bun run setup:google`        | Configure dedicated Google OAuth (`Projects/remy-id`) and sync to the Worker (`-- --sync` to overwrite) |
| `bun run setup:google:open`   | Open the exact Google Cloud Console OAuth client page and copy the primary redirect URI                 |
| `bun run register:client`     | Register an OAuth client for a downstream Remy app                                                      |
| `bun run email:status`        | Check Cloudflare Email Sending status                                                                   |
| `bun run deploy`              | Generate migrations, connect, and deploy straight to Cloudflare                                         |
| `bun run smoke`               | Check live health, OIDC issuer, Turnstile, Google config, and admin routes                              |

## Google Sign-In Setup (Dedicated OAuth Client)

Google credentials live in NodeWarden folder **`Projects/remy-id`** as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (never share another app's GCP project or OAuth client).

1. Run `bun run setup:google -- --sync` (it opens Google Cloud Console and copies the primary callback URI to your clipboard).
2. In a dedicated **Remy ID** GCP project, set OAuth consent screen branding to **Remy ID** (External).
3. Create a **Web application** OAuth client named `remy-id` with:
   - **Authorized JavaScript origins:**
     - `https://remy-id.ubuntusoftware.net`
     - `https://remy-id.gedw99.workers.dev`
   - **Authorized redirect URIs:**
     - `https://remy-id.ubuntusoftware.net/api/auth/callback/google`
     - `https://remy-id.gedw99.workers.dev/api/auth/callback/google`
4. Paste the **Client ID** and **Client Secret** into the masked terminal prompt. The script saves both in NodeWarden (`Projects/remy-id`) and syncs them to the Worker.
5. Run `bun run smoke` and confirm `OK /api/config google: enabled`.

## Where Things Go

- [`AGENTS.md`](AGENTS.md) — Repo rules and `remy-remotion` conventions.
- [`plans/README.md`](plans/README.md) — Ordered setup and rollout plan.
- `src/auth.ts` — Better Auth server config (`emailOTP`, `jwt`, `oauthProvider`, Google social provider, audit hooks).
- `src/lib/auth-client.ts` — Browser client config (`oauthProviderClient`).
