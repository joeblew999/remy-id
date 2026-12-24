# remy-id

Minimal shared **OpenID Connect / OAuth 2.1 identity provider** for Remy apps, built on **Cloudflare Workers + [Void](https://void.cloud)** with **Better Auth** (`@better-auth/oauth-provider` + `jwt()` + `emailOTP()`).

**Identity only:** answers _who is this person?_ (`sub`, `email`, `email_verified`, `name`). Every app keeps its own permissions (`remy-sport` keeps its rules and roles; `remy-workforce` keeps `ADMIN` / `CITY_LEAD` / `SCOUT` / `ADS_MANAGER`).

## Live Addresses

| Environment  | Address                                       |
| ------------ | --------------------------------------------- |
| Production   | `https://remy-id.ubuntusoftware.net`          |
| Workers URL  | `https://remy-id.gedw99.workers.dev`          |
| OIDC Issuer  | `https://remy-id.ubuntusoftware.net/api/auth` |
| MCP          | `https://remy-id.ubuntusoftware.net/api/mcp`  |
| Email sender | `remy-id@ubuntusoftware.net`                  |

## One Architecture: the oRPC Contract

Every capability is a procedure in the oRPC contract (`src/contract/`), implemented once in `src/app/` and
listed in `src/lib/admin-catalog.ts`. The Web pages (`/admin/*`, `/account`), the CLI (`bun run admin`,
`bun run setup`, `bun run doctor`) and MCP (`/api/mcp`, tools generated from the contract) all call the
same procedure, so they can't drift; `tests/admin-alignment.test.ts` and `tests/unity.test.ts` fail if they do. Each
procedure has one access rule, a scope from `src/lib/scopes.ts` or anyone: a browser session holds `account:*`, staff
and the signed CLI hold the admin scopes, and an MCP token holds the scopes it was granted. Only protocol endpoints live
outside it: OAuth/OIDC and sign-in under `/api/auth`, `/.well-known/*`, `/health`. Old REST paths (`/api/clients`,
`/api/me`, …) still answer from the contract, marked `Deprecation: true`. See [`AGENTS.md`](AGENTS.md) (_Adding a
procedure_).

## Commands

| Command                            | What it does                                                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `mise install && bun install`      | Install toolchain and dependencies (`void prepare`)                                                                    |
| `bun run dev`                      | Local dev server (`fnox exec -- vp dev`); email codes in the Void inbox                                                |
| `bun run db:seed`                  | `void db seed`: **reset** local D1, re-apply migrations, load sample data (`src/db/seed.ts`); restart `dev` after      |
| `bun run check`                    | Format + lint + typecheck (`src`, `cli`, `tests`) + tests — run before every deploy                                    |
| `bun run deploy`                   | `check` → migrations → deploy to Cloudflare → `smoke`                                                                  |
| `bun run smoke`                    | Live checks: health, OIDC, sign-in config, pages, closed doors (ID-token sign-in, account endpoints), MCP lock-down    |
| `bun run doctor`                   | Setup checklist: NodeWarden vs Worker, live probes (Google, Turnstile, MCP), next action                               |
| `bun run setup <item>`             | Set up one item: `secrets`, `turnstile`, `google`, `apple`, `mcp`, `email-otp` (`-- --wizard`, `-- --sync`)            |
| `bun run setup <item> -- --remove` | Remove that item completely (Worker, NodeWarden, provider side); `--keep-vault`, `--keep-provider`, `--yes`            |
| `bun run setup:selftest`           | Remove and set up again every ready item, with a results table (`-- --production`, `--include-core-secrets`, `--json`) |
| `bun run admin <area> <action>`    | Admin CLI over the contract: `clients`, `users`, `audit`, `keys` (run through fnox to sign requests on production)     |
| `bun run register:client`          | Register or re-sync an OAuth client for a downstream Remy app                                                          |
| `bun run setup app <action>`       | A Remy app: `add`, `check`, `update`, `remove`, `list` (its clients, bundle ids, the token-exchange grant)             |
| `bun run prove:exchange`           | Local proof of the token exchange (fake Apple via `bun run fake:providers`): sign-in, refusals, removal                |
| `bun run email:status`             | Check Cloudflare Email Sending status                                                                                  |

## Setup

`bun run doctor` shows what is ready and the next step; `bun run setup <item>` walks through it (browser steps open in
`REMY_ID_BROWSER`, Chrome by default via `mise.toml`), stores secrets in NodeWarden (`Projects/remy-id`), syncs them to
the Worker, and verifies with a live probe. The same checklist, with the same remove and restore actions, is at
`/admin/setup` and in the MCP tools `setup_status`, `setup_remove`, `setup_restore`.

**MCP connector:** `bun run setup mcp` registers `remy-id-mcp` (staff only, with a consent screen) for the default
scopes `setup:read setup:write setup:remove clients:read users:read audit:read keys:read`; `-- --grant clients:delete`
adds the opt-in one, `-- --revoke <scope>` removes one. A revoke works at once; after a grant, reconnect the connector.
The connector sees only the tools its token's scopes unlock. Its redirect URIs include Claude Code's OAuth callbacks
(`http://localhost:33418/callback`, `http://127.0.0.1:33418/callback`): production allows those http redirects for
`remy-id-mcp` only, and still requires its client secret (plans/native-apps.md, "Redirects for web clients").

**Google:** `bun run setup google -- --wizard` guides the Google Cloud console (dedicated `remy-id` project, Web
application client, origins and redirect URIs for both addresses above), imports the downloaded client JSON (then moves
it to the Trash), and checks with Google that the redirect URI and the client secret are accepted.

## Upgrading Void and Vite+

Void and Vite+ ship often; a release can change how this app must be written (Void 1.19 builds the Better Auth
instance once per origin, so `src/auth.ts` may not read the request). Upgrade on a branch:

1. `bun run upgrade:check` lists what is behind and links every skipped release's notes. Read each one: "Breaking",
   "Upgrade Guide", and fixes that touch Better Auth, D1, middleware or deploys.
2. Bump the pins together: `void`, `@void/react` and `@void/md` share one version; `vite` and its `overrides` entry are
   the `@voidzero-dev/vite-plus-core` build that the new `vite-plus` depends on. Then `bun install` (Void's postinstall
   checks `src/auth.ts`).
3. Change the code the notes require, with a test that fails on the old behaviour.
4. `bunx vp check --fix --continue-on-error` (newer Oxlint/Oxfmt), then `bun run check`.
5. On the dev server: an email-code sign-in, `/account`, `/admin/*`, and `bun run prove:exchange` with
   `bun run fake:providers`.
6. Deploy (`bun run deploy`, which checks and smoke-tests), then `bun run doctor`.

## Where Things Go

- [`AGENTS.md`](AGENTS.md) — Repo rules (oRPC contract for everything, setup round-trips, identity only).
- [`plans/`](plans/README.md) — Plans, each with its state (active and done), indexed in `plans/README.md`.
- `src/contract/` — The oRPC contract; `src/app/` — its implementation; `src/lib/` — shared domain logic.
- `src/auth.ts` — Better Auth server config (`emailOTP`, `jwt`, `oauthProvider`, social providers, hooks).
- `cli/` — The CLI (`bun run setup`, `admin`, `doctor`, `smoke`).
- [`clients/`](clients/README.md) — The shared app-side client every Remy app imports (Rust core, Tauri plugin, TypeScript bindings, example app); `bun run client:check`.
