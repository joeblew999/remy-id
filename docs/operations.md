# Operating Remy ID

For the people who build and run Remy ID from this repository: its live addresses, commands, setup, staging and
upgrades. Developers adding sign-in to an app, and anyone running their own Remy ID, start at the
[README](../README.md) and the `/docs` pages instead (their source is in `src/pages/docs/`).

Minimal shared **OpenID Connect / OAuth 2.1 identity provider** for Remy apps, built on **Cloudflare Workers + [Void](https://void.cloud)** with **Better Auth** (`@better-auth/oauth-provider` + `jwt()` + `emailOTP()`).

**Identity only:** answers _who is this person?_ (`sub`, `email`, `email_verified`, `name`). Every app keeps its own permissions (`remy-sport` keeps its rules and roles; `remy-workforce` keeps `ADMIN` / `CITY_LEAD` / `SCOUT` / `ADS_MANAGER`).

## Live Addresses

| Environment  | Address                                       |
| ------------ | --------------------------------------------- |
| Production   | `https://remy-id.ubuntusoftware.net`          |
| Workers URL  | `https://remy-id.gedw99.workers.dev`          |
| OIDC Issuer  | `https://remy-id.ubuntusoftware.net/api/auth` |
| MCP          | `https://remy-id.ubuntusoftware.net/api/mcp`  |
| Email sender | `remy-id@remy-id.ubuntusoftware.net`          |
| Staging      | `https://remy-id-staging.ubuntusoftware.net`  |

## One Architecture: the oRPC Contract

Every capability is a procedure in the oRPC contract (`src/contract/`), implemented once in `src/app/` and
listed in `src/lib/admin-catalog.ts`. The Web pages (`/admin/*`, `/account`), the CLI (`bun run admin`,
`bun run setup`, `bun run doctor`) and MCP (`/api/mcp`, tools generated from the contract) all call the
same procedure, so they can't drift; `tests/admin-alignment.test.ts` and `tests/unity.test.ts` fail if they do. Each
procedure has one access rule, a scope from `src/lib/scopes.ts` or anyone: a browser session holds `account:*`, staff
and the signed CLI hold the admin scopes, and an MCP token holds the scopes it was granted. Only protocol endpoints live
outside it: OAuth/OIDC and sign-in under `/api/auth`, `/.well-known/*`, `/health`. One old REST path,
`POST /api/clients` (other apps' setup scripts call it), still answers from the contract; the others are gone. See [`AGENTS.md`](../AGENTS.md) (_Adding a
procedure_).

## Commands

**The `remy-id` command** carries the operator commands without a checkout, Bun or Node: one binary per OS on every
GitHub release (`mise use github:joeblew999/remy-id`, or download `remy-id-<os>-<cpu>` and check it against
`SHA256SUMS`). `remy-id setup`, `doctor`, `admin`, `smoke`, `logs` and `deploy` are the `bun run` scripts of the same
name, through the same target runner: `remy-id doctor --target staging` is `bun run doctor -- --target staging`. Each
takes `--help` and `--version`. `deploy`, and the setup steps that still run Void from source (`void secret`,
`void email`, `void db execute`), need a Remy ID checkout: run `remy-id` inside one, or set `REMY_ID_CHECKOUT`.
`bun run build:cli` builds the binaries into `build/cli/` (`-- --only host` for this machine). A `vX.Y.Z` tag (the
owner's) makes a release: `.github/workflows/release.yml` checks the tag against `package.json`'s `version`, runs the
gate and publishes the binaries, `SHA256SUMS` and the tag's [CHANGELOG.md](../CHANGELOG.md) section. Versions and
upgrade notes: [CHANGELOG.md](../CHANGELOG.md).

Three command-line tools, called the same everywhere:

- **Setup CLI**: `bun run setup <item>` (and `bun run doctor`) sets Remy ID up and takes each item down again (secrets,
  Turnstile, Google, Apple, MCP, Cloudflare Access, email codes, apps). Also called the setup wizard. With no
  terminal, a question no flag answered stops the run at once and names the flag (`--with`, `--without`, `--yes`, …).
- **Admin CLI**: `bun run admin <area> <action>`, day-to-day staff work on clients, users, audit and keys.
- **Void CLI**: `void …`, Void's own tool for deploys, the database, email and Worker secrets; the scripts below call it.

Both Remy ID CLIs call the oRPC contract, like the Web pages and MCP. Every other `bun run` command is a script.

| Command                            | What it does                                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise install && bun install`      | Install toolchain and dependencies (`void prepare`)                                                                                                                 |
| `bun run dev`                      | Local dev server (through the target runner); email codes in the Void inbox                                                                                         |
| `bun run db:seed`                  | `void db seed`: **reset** local D1, re-apply migrations, load sample data (`src/db/seed.ts`); restart `dev` after                                                   |
| `bun run check`                    | Format + lint + typecheck (`src`, `cli`, `tests`) + tests — run before every deploy                                                                                 |
| `bun run deploy`                   | D1/KV ids by name → `check` → migrations → deploy to Cloudflare → `smoke` (`-- --target staging` first: prove it there)                                             |
| `bun run setup -- --target <name>` | The walk: the target from nothing to fully set up (vault → email → deploy → secrets → Turnstile → Google → Apple → MCP → Access → smoke); bare `setup` prints help  |
| `bun run setup -- --remove-all`    | Every item's remove, newest first, then a nothing-left check (refuses production; `--keep-data`, `--yes`)                                                           |
| `bun run void <args>`              | Any `void` command on the target, with its secrets: `secret list`, `project logs`, `db execute --remote …`                                                          |
| `bun run smoke`                    | Live checks: health, OIDC, sign-in config, pages, closed doors (ID-token sign-in, account endpoints), MCP lock-down                                                 |
| `bun run doctor`                   | Setup checklist: the vault vs Worker, live probes (Google, Turnstile, MCP), next action                                                                             |
| `bun run setup <item>`             | Set up one item: `secrets`, `turnstile`, `google`, `apple`, `mcp`, `access`, `email-otp` (`-- --wizard`, `-- --sync`)                                               |
| `bun run setup <item> -- --remove` | Remove that item completely (Worker, the vault, provider side); `--keep-vault`, `--keep-provider`, `--yes`                                                          |
| `bun run setup:selftest`           | Remove and set up again every ready item (`-- --live`, `--include-core-secrets`, `--json`); `-- --from-nothing`: the whole cycle                                    |
| `bun run admin <area> <action>`    | Admin CLI over the contract: `clients`, `users`, `audit` (incl. `audit health`), `keys` (incl. `keys revoke <id> --yes`); lists take `--limit`, `--cursor`, `--all` |
| `bun run register:client`          | Register or re-sync an OAuth client for a downstream Remy app                                                                                                       |
| `bun run secrets:move`             | Copy the target's secrets from NodeWarden into Sigillo, then compare the two by name and value hash (`-- --check` only compares)                                    |
| `bun run secrets:restore`          | Put values removed from Sigillo back from this Mac's keychain (`-- NAME …`; none: every kept one)                                                                   |
| `bun run setup app <action>`       | A Remy app: `add`, `check`, `update`, `remove`, `list` (its clients, bundle ids, the token-exchange grant)                                                          |
| `bun run prove:exchange`           | Local proof of the token exchange (fake Apple via `bun run fake:providers`): sign-in, refusals, removal                                                             |
| `bun run email:status`             | Check Cloudflare Email Sending status                                                                                                                               |
| `bun run email:setup`              | Onboard the sender's domain for Cloudflare Email Sending (shows the DNS changes and asks first)                                                                     |
| `bun run logs`                     | Remy ID's own log lines from Cloudflare (`--since 6h`, `--event 'auth.*'`, `--outcome`)                                                                             |
| `bun run logs:tail`                | Live tail of the production Worker (`void project logs`)                                                                                                            |
| `bun run client:check`             | The shared app-side client (`clients/`): Rust fmt, clippy, tests, and the TypeScript tests                                                                          |
| `bun run scale:seed` / `measure`   | Fill a local D1 with 1M users and time the hot queries (`scale:indexes`, `scale:clean` removes it)                                                                  |

## Setup

`bun run doctor` shows what is ready and the next step; `bun run setup <item>` walks through it (browser steps open in
`REMY_ID_BROWSER`, Chrome by default via `mise.toml`), stores secrets in the vault (NodeWarden `Projects/remy-id`, or
Sigillo `remy-id/production` once its tokens are in the keychain; [plans/secrets.md](../plans/secrets.md)), syncs them to
the Worker, and verifies with a live probe. The same checklist, with the same remove and restore actions, is at
`/admin/setup` and in the MCP tools `setup_status`, `setup_remove`, `setup_restore`.

**MCP connector:** `bun run setup mcp` registers `remy-id-mcp` (staff only, with a consent screen) for the default
scopes `setup:read setup:write setup:remove clients:read apps:read users:read audit:read keys:read`;
`-- --grant clients:delete` or `-- --grant apps:remove` adds an opt-in one, `-- --revoke <scope>` removes one. A revoke works at once; after a grant, reconnect the connector.
The connector sees only the tools its token's scopes unlock. Its redirect URIs include Claude Code's OAuth callbacks
(`http://localhost:33418/callback`, `http://127.0.0.1:33418/callback`): production allows those http redirects for
`remy-id-mcp` only, and still requires its client secret (plans/native-apps.md, "Redirects for web clients").

**Cloudflare Access:** `bun run setup access` puts Cloudflare Access in front of `/admin` and the staff procedures
(plans/admin-access.md): staff prove their email with Cloudflare's one-time PIN before Remy ID's own sign-in, and the
CLIs send the target's service token (`CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` in NodeWarden). It needs Zero
Trust on the Cloudflare account and the Access permissions on the Shared token; it says which dashboard step is missing.
Until it is set up the Worker's Access check is off. `-- --remove` takes it all away again, from the terminal only.

**Google:** `bun run setup google -- --wizard` guides the Google Cloud console (dedicated `remy-id` project, Web
application client, origins and redirect URIs for both addresses above), imports the downloaded client JSON (then moves
it to the Trash), and checks with Google that the redirect URI and the client secret are accepted.

## Staging

A second Remy ID to prove changes on before production: Worker `remy-id-staging`, its own D1, KV, queues, rate-limit
namespaces, Analytics Engine dataset, sending subdomain, secrets (NodeWarden `Projects/remy-id-staging`) and provider
pieces, test sign-in on. Every name follows from "staging" (AGENTS.md, _the naming convention_), and every script takes
`-- --target staging` (AGENTS.md, _Staging: deploy there first_).

```sh
bun run setup -- --target staging            # from nothing to fully set up; pauses only where you must act
bun run deploy -- --target staging           # every change, before bun run deploy
bun run doctor -- --target staging           # where it stands
bun run setup -- --remove-all --target staging   # take it all down again (never production)
bun run setup:selftest -- --from-nothing --target staging   # remove-all, then set up from nothing, then smoke
```

Then sign in at `https://remy-id-staging.ubuntusoftware.net/sign-in` with an `ADMIN_EMAILS` address. Another
environment is a name in `DEPLOY_TARGET_NAMES` (`src/lib/deploy-targets.ts`) plus its fnox profile in `fnox.toml`.

## For Remy Apps

What other apps use, and where its code is, is in [`AGENTS.md`](../AGENTS.md) (_What other apps use_): sign-in (OpenID
Connect), app registration (`POST /api/clients`, `bun run setup app`), token checking and notices to apps. Apps sign in
through the shared client in [`clients/`](../clients/README.md). An app's API checks access tokens itself: a client that
asks for `resource=api://<app id>` gets a 15-minute JWT access token (`typ: at+jwt`, EdDSA, keys at `/api/auth/jwks`),
which `AccessTokenVerifier` (Rust) or `createAccessTokenVerifier` (`tauri-plugin-remy-id-api/verify`) checks without
calling Remy ID. Without `resource` the access token stays opaque. Refresh tokens stay opaque and revocable.

## Built for a Million Users

- **Database:** D1 with read replicas; pages and security reads (disabled users, staff, grants, revocations) read the
  primary, `/api/rpc` carries the D1 bookmark. Every hot query uses an index; tables change only by expand/contract
  (`tests/migrations.test.ts`). Lists page by key (`cursor`, up to 200 a page) on the Web, the CLI and MCP alike.
- **Rate limits:** Cloudflare rate-limit bindings per IP, per email address and per OAuth client
  (`src/lib/auth-rate-limits.ts`); each sign-in code also allows only 3 tries.
- **Queues:** retries of the emails a person gets, sign-in codes and security emails (`sign-in-codes`), notices
  to apps (`notices`), Apple revokes (`provider-revocations`), each retried on its own (`src/queues/`).
- **Jobs** (`src/crons/`): `cleanup` (03:17 UTC: expired sessions, tokens and codes; audit rows after 30 days),
  `security-events` (every 5 min: re-sends lost notices), `health` (every 5 min: emails staff when sign-ins, code
  emails or notices go wrong, at most once an hour per check; `bun run admin audit health`), `signing-keys` (hourly:
  rotates the signing key every 90 days, publishing the next one 48 hours ahead).
- **Watching it:** counts go to Analytics Engine (`remy_id_auth`), one log line per change or sign-in event with no
  email, name, IP or token in it (`bun run logs`); Cloudflare's per-request logs are off. See
  [`plans/metrics-and-keys.md`](../plans/metrics-and-keys.md) and [`plans/observability.md`](../plans/observability.md).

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

- [`AGENTS.md`](../AGENTS.md) — Repo rules (oRPC contract for everything, setup round-trips, identity only).
- [`plans/`](../plans/README.md) — Plans, each with its state (active and done), indexed in `plans/README.md`.
- `src/contract/` — The oRPC contract; `src/app/` — its implementation; `src/lib/` — shared domain logic.
- `src/auth.ts` — Better Auth server config (`emailOTP`, `jwt`, `oauthProvider`, social providers, hooks).
- `cli/` — The CLI (`bun run setup`, `admin`, `doctor`, `smoke`, `logs`).
- `src/crons/`, `src/queues/` — Background jobs and queue consumers; `src/db/schema/`, `src/db/migrations/` — Remy ID's tables.
- [`clients/`](../clients/README.md) — The shared app-side client every Remy app imports (Rust core, Tauri plugin, TypeScript bindings, example app); `bun run client:check`.
