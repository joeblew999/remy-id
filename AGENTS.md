# AGENTS.md — remy-id

Minimal shared OpenID Connect / OAuth 2.1 identity provider for Remy apps, built on **Cloudflare Workers + [Void](https://void.cloud)** + `fnox`/Sigillo + `mise` + `package.json` scripts.

## Void

Remy ID is a Void app: **Void's docs are the reference**, not other repos. Before changing Void config, routes, middleware, pages, auth, database, tests, or deploy, read `node_modules/void/docs/` (`guide/index.md`, `reference/api.md`, `reference/config.md`, `reference/cli.md`) and use `.claude/skills/void`. Prefer what Void provides over hand-written code.

## Core Rules

- **Everything goes through the oRPC contract.** Every capability is a procedure in `src/contract/` (implemented in `src/app/`, catalogued in `src/lib/admin-catalog.ts`). Web pages, CLIs (`bun run admin`, `bun run setup`, …), and MCP (`/api/mcp`) all call that same procedure through the typed oRPC client (`src/lib/rpc-client.ts`) or generated MCP tools. No hand-written REST routes and no `fetch("/api/…")` in pages; the one legacy REST path kept is `POST /api/clients` (`src/lib/rest-face-spec.ts`), served from the contract via registration credential or HMAC. Protocol endpoints stay outside: `/api/auth/*`, `/.well-known/*`, `/health`, `/api/rpc`, `/api/mcp`. Every procedure carries one access rule (scope from `src/lib/scopes.ts`, or anonymous), enforced once by shared middleware (default deny).
- **Identity only.** Never put ReBAC, org hierarchies, team roles, or app-specific business logic in `remy-id`. Public screens are `/sign-in`, `/consent`, and `/account`; staff manage Remy ID at `/admin/*` (setup, apps, clients, users, audit, keys).
- **Every command is a `package.json` script** (`bun run <script>`). Operator scripts are also exposed through the standalone `remy-id` binary (`cli/remy-id-commands.ts`), built by `bun run build:cli`, and Worker release bundles are built by `bun run build:bundle`. Never run `bun cli/…` directly from PATH in scripts; use `scriptCommand()` (`cli/runtime.ts`).
- **Never wait on a question unattended.** Every CLI prompt must accept an up-front flag named in `readLine(label, hidden, flag)`; without a TTY it exits immediately naming that flag. Bare `bun run setup` prints help; the walk starts only on an explicitly named `--target`.
- **Every setup item round-trips.** Anything `bun run setup` creates has a matching `--remove`; `bun run setup -- --remove-all --target <name>` tears down an unprotected environment newest-first and verifies nothing is left (never production). `bun run self-host:selftest -- --target staging` proves the full standalone binary + bundle lifecycle on a real throwaway Cloudflare instance (`selfhost-check`).
- **Secrets come from the instance's secrets store** via `cli/target.ts`. Never commit `.env`, `.dev.vars`, or `.remy-id/`. Never run two `fnox`/NodeWarden vault commands concurrently.
- **Stage before production.** Always run `bun run deploy -- --target staging` (gate → deploy → live smoke) before `bun run deploy`. Commit `void.lock.json` only in its production state (after `bun run check` or `bun run deploy`).
- **Email sender:** each target sends from its own sending subdomain (`remy-id@remy-id.ubuntusoftware.net` for production, `remy-id@remy-id-staging.ubuntusoftware.net` for staging; never `id.ubuntusoftware.net`).
- **OAuth / OIDC stack:** `@better-auth/oauth-provider` + `jwt({ disableSettingJwtHeader: true })` with `disabledPaths: ["/token"]` (never the deprecated `oidcProvider` plugin).
- **Single-primary D1:** `database: { readReplication: false }` in `void.config.ts`. Always use Void's single `db` (`import { db } from "void/db"`).
- **Apps sign in through `clients/`** (Rust `remy-id-client`, `tauri-plugin-remy-id`, `clients/js`). Keep the shared surface backward compatible and run `bun run client:check` whenever touching `clients/` or OIDC/JWKS/token-exchange endpoints.
- **Versions:** `version` in `package.json` is reported by `/health`, MCP, and `remy-id --version`. Release tags (`vX.Y.Z`, `clients-vX.Y.Z`) are the owner's.

## Environments & Targets

- **Production:** Worker `remy-id` at `https://remy-id.ubuntusoftware.net` (`protected: true`, default when `--target` is omitted).
- **Staging:** Worker `remy-id-staging` at `https://remy-id-staging.ubuntusoftware.net` (`--target staging`, `TEST_SIGN_IN=on`).
- **Instance file:** `remy-id.instance.json` defines service slug, domain, zone, environments, and secrets store (`env`, `fnox`, or `sigillo`). Every target name (Worker, host, D1, KV, queues, sender) is derived by `deriveTarget()` in `src/lib/deploy-targets.ts`. D1/KV ids are resolved by name and stored in `instance-state/<service>.<domain>.json`.
- **Target runner (`cli/target.ts`):** strips `--target`, drops shell `REMY_ID_TARGET`/`FNOX_PROFILE`/`REMY_ID_VAULT`, loads that target's secrets (from `.remy-id/<target>.env` + shell for `env`; from Sigillo when keychain tokens are present; else `fnox -P <profile>`), and sets `REMY_ID_TARGET`. Never set `REMY_ID_TARGET` by hand or add staging-only scripts.
- **One deploy at a time per checkout** with no `bun run dev` or tests running concurrently (Void writes one `.void-wrangler.jsonc`).

## Wording & i18n

- Calm, formal, plain English in sentence case; no slang, jokes, or exclamation marks; buttons name actions ("Revoke access").
- **Terms:** "sign in" (verb), "sign-in" (noun), "sign-in code", "app" (never "client" on public screens), "account", "administrator", "Remy ID".
- **No internal names on public screens:** Worker, NodeWarden, D1, KV, JWKS, fnox, Void, oRPC.
- **Public copy** lives in Paraglide (`messages/*.json`, 27 languages, compiled by `bun run messages`). Staff UI/CLIs and `/docs` (`src/pages/docs/*.md`) stay English.

## Shared Surface (`clients/` ↔ `src/`)

| Piece              | App side (`clients/`)                                                     | Server side (`src/`)                                                                                        |
| ------------------ | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Sign-in (OIDC)     | `clients/remy-id-client/`, `clients/tauri-plugin-remy-id/`, `clients/js/` | `src/auth.ts`, `src/routes/.well-known/`                                                                    |
| App registration   | app setup script + registration credential                                | `POST /api/clients`, `src/lib/clients.ts`, `src/lib/registration-credentials.ts`, `src/lib/app-registry.ts` |
| Token verification | `clients/remy-id-client/src/jwt.rs`, `clients/js/src/verify.ts`           | `/api/auth/jwks` (`src/lib/keys.ts`), `src/lib/token-exchange.ts`                                           |
| Security notices   | app events URL                                                            | `src/lib/security-events.ts`, `src/queues/notices.ts`                                                       |

## Adding a Procedure

1. **Contract (`src/contract/`):** add to `admin.ts`, `account.ts`, or `public.ts` with `.meta(requires("<scope>"))` or `.meta(anonymous())`. Write/destructive procedures also declare `audits(...)` so the audit door (`src/app/rpc.ts`) records every mutation before running.
2. **Scope (`src/lib/scopes.ts`):** reuse or add with `kind`, `holder` (`self` or `admin`), `bearer` policy (`never`, `default`, or `opt-in`), and consent text.
3. **Catalog (`src/lib/admin-catalog.ts`):** add a row in `ADMIN_CAPABILITIES` or `SELF_CAPABILITIES` (`rest: null`).
4. **Router (`src/app/`):** implement on shared `os` from `src/app/rpc.ts`, keep domain logic in `src/lib/*`, assemble in `src/app/router.ts`.
   - Use Void's `db` (`import { db } from "void/db"`) with Drizzle (`@schema`, `@auth-schema`); never `.prepare(`.
   - Mirror table outputs via `createSelectSchema(table, overrides).pick({…})` from `void/drizzle-zod`.
   - Unbounded lists must use keyset pagination (`PageInputSchema`, `pageOf`, `keyset()`, `cappedCount()`).
   - `cli/`, `src/contract/`, `src/pages/`, and `src/components/` never import `void/db` (`tests/layers.test.ts`).
5. **Surfaces:** pages call `rpc.<path>()` gated by `can(useViewer(), scope)`; CLI uses `adminRpc()` in `cli/_lib.ts`.
6. **Tests:** add to `PLAN_RULES` in `tests/access.test.ts`, and test on local D1 via `setupTestEnv()` (`tests/_env.ts`) and `Mailbox` (`void/email/testing`).

## Changing the Database

D1 migrations run before new code deploys and cannot be rolled back. Always use **expand/contract**: add nullable columns or new tables first, backfill in batches, switch reads, and drop old columns in a later release. Never rename or retype a column in place. `tests/migrations.test.ts` blocks table rebuilds, drops, renames, and unfiltered `UPDATE`/`DELETE` unless explicitly annotated with `-- remy-id:allow-rebuild <reason>` and `-- void:allow-destructive`.
