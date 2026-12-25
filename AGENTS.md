# AGENTS.md — remy-id

Minimal shared OpenID Connect / OAuth 2.1 identity provider for Remy apps, following the **`remy-remotion`** pattern (**Cloudflare Workers + [Void](https://void.cloud)** + `fnox` + `mise` + `package.json` scripts).

## Void

Remy ID is a Void app: **Void's docs, issues and PRs are the reference**, not other repos. Before writing or changing anything Void does (config, routes, middleware, pages, auth, database, tests, deploy), read the version-matched docs in `node_modules/void/docs/` (start at `guide/index.md`, `reference/api.md`, `reference/config.md`, `reference/cli.md`) and use the `void` skill (`.claude/skills/void`, linked from the installed package as `void init` does). Prefer what Void already provides over hand-written code.

## Core Rules

- **Everything goes through the oRPC contract — one unified architecture.** Every capability is a procedure in `src/contract/` (implemented in `src/app/`, listed in `src/lib/admin-catalog.ts`). The Web pages, the CLI (`bun run admin`, `bun run setup`, …) and MCP all call that same procedure through the typed oRPC client (`src/lib/rpc-client.ts`) or the generated `/api/mcp` tools — never a private route of their own. Add the procedure first, then wire every surface to it. No hand-written REST routes and no `fetch("/api/…")` in pages; the one legacy REST path left, `POST /api/clients` (other apps' setup scripts call it), is served from the contract with its shape kept; the other legacy REST paths were deleted (2026-12-24) and nothing new joins it. Only protocol endpoints stay outside: Better Auth's OAuth/OIDC and sign-in under `/api/auth`, `/api/auth/jwks`, `/.well-known/*`, `/health`, the `/api/rpc` and `/api/mcp` transports (both generated from the contract). Every procedure carries one access rule — a scope from `src/lib/scopes.ts`, or anyone — checked once by the shared middleware (default deny); `POST /api/clients` is the REST face's only row (`src/lib/rest-face-spec.ts`), which calls the router. See _Adding a procedure_ below. The alignment and unity tests fail on drift.
- **Every setup item round-trips, and so does a whole environment.** Whatever the setup wizard creates (Worker secrets, NodeWarden items, the provider side in Google Cloud / Apple / Cloudflare, OAuth clients, and for a target the email sending subdomain and its first deploy: Worker, domain, D1, KV, queues) has an equally complete remove, through `setup.remove` / `setup.restore` where the Worker is involved, the same from CLI, Web and MCP. `bun run setup -- --remove-all --target <name>` runs every remove, newest first, and checks nothing is left (never production). `bun run setup:selftest` proves each item; `bun run setup:selftest -- --from-nothing --target staging` proves the whole cycle. `bun run self-host:selftest` proves a stranger's whole lifecycle with the compiled binary from a release (init, self-host, update, a later release, a refused skip past a floor, backup, remove, nothing left): against a fake Cloudflare by default and in CI, `-- --real --target staging` as a throwaway instance (`selfhost-check`) on our account. **Every proof is a script:** a check worth running once is worth a script that runs it again.
- **Plans always say what state they're in.** Each file in `plans/` starts with `Status: **proposed|agreed|building|parked|done**` and a line on what's left; `plans/README.md` lists every plan with the same state. Close a plan in the change that finishes it: every open item is done or moved to a named active plan, never left dangling. A replaced plan is deleted. `tests/plans.test.ts` fails on drift.
- **Identity only.** Never put ReBAC, org hierarchies, team roles, or app-specific business logic in `remy-id`.
- **Never copy the old `remy-auth` prototype.** Keep this repo single-purpose and small: the screens people see are `/sign-in`, `/consent` and `/account`; staff manage Remy ID at `/admin/*` (setup, apps, clients, users, audit, keys).
- **Every command is a `package.json` script.** Run everything via `bun run <script>`. The operator scripts are also
  **the `remy-id` binary**'s commands (`cli/remy-id-commands.ts`; a new one gets a row there): it runs them through
  the same target runner, so the two never differ. A script runs another script with `scriptCommand()`
  (`cli/runtime.ts`), never `bun cli/…` from PATH, and writes commands in messages as `bun run …` (the binary prints
  them as `remy-id …`). Only steps that run Void from source spawn `bunx void` (`voidRun`, `requireCheckout`).
- **Never wait on a question unattended.** Every question the CLIs ask takes a flag that answers it up front, named in
  `readLine(label, hidden, flag)`; with no terminal the question stops the run at once with that flag. Bare
  `bun run setup` prints help: the walk starts only on a target named with `--target` (or one a person types).
- **Versions:** `version` in `package.json` (semver) is what `/health`, the MCP server and `remy-id --version`
  report; `CHANGELOG.md` gets an entry with **Upgrade notes** in the change that needs one. Release tags `vX.Y.Z`
  (`.github/workflows/release.yml` builds and publishes the binaries) are the owner's.
- **Use the names in _Names we use_ below,** in docs, code comments, plans and when talking with the owner.
- **Secrets come from the instance's secrets store,** through the target runner (_Names we use_). Ours is `fnox`: NodeWarden (`Projects/remy-id` and `Shared`) through `fnox exec --`, or **Sigillo** when this Mac's keychain holds its tokens (service `sigillo-token`, accounts `remy-id` and `shared`; the runner picks, [`plans/secrets.md`](plans/secrets.md)). `fnox.toml` lists the names either way until the cut-over. Never commit `.env`, `.dev.vars` or `.remy-id/`.
- **Deploy straight to Cloudflare** (`bun run deploy` → `void deploy --platform cloudflare`), **after proving the change on staging** (`bun run deploy -- --target staging`, _Staging: deploy there first_ below).
- **Run `bun run check` before deploying** (format + lint + typecheck of `src`, `cli`, `tests` + tests; `bun run deploy` runs it first and stops if it fails).
- **Email sender carries the service name, on Remy ID's own sending subdomain:** each target's `sender` in `src/lib/deploy-targets.ts` (`email.from`). Production sends from `remy-id@remy-id.ubuntusoftware.net` (since 2026-12-24; the sign-in site's hostname, onboarded with `bun run email:setup`): `ubuntusoftware.net` shares mail across services, and a subdomain keeps Remy ID's reputation and Cloudflare suppression list its own. Staging sends from `remy-id@remy-id-staging.ubuntusoftware.net`. Never `id.ubuntusoftware.net`: another identity provider's, already onboarded.
- **Use `@better-auth/oauth-provider` + `jwt({ disableSettingJwtHeader: true })`** with `disabledPaths: ["/token"]` (never the deprecated `oidcProvider` plugin removed in Better Auth 1.7).
- **Apps sign in through `clients/`.** The shared app-side client (Rust core, Tauri plugin, TS bindings) lives in `clients/` and is released by git tag `clients-vX.Y.Z`; apps supply only their ids as configuration. Its Rust side is checked by `bun run client:check` (not part of `bun run check`); see `clients/README.md`.
- **Service-to-service calls** (e.g., `remy-workforce` → `wingpost` / `hermoso`) use scoped API tokens via `fnox`, not user browser sessions.

## Names we use

The owner and agents talk in these names; use them, and add a name here before using a new one.

- **Production**: Worker `remy-id` at `https://remy-id.ubuntusoftware.net`. **Staging**: Worker `remy-id-staging` at
  `https://remy-id-staging.ubuntusoftware.net`, where every change is proven first. Each is a **target** (also an
  **environment**), picked with **`--target <name>`** (`bun run <script> -- --target staging`; production when absent).
- **The instance**: one Remy ID installation's settings, `remy-id.instance.json` (checked by `src/lib/instance.ts`):
  service slug (`remy-id`), domain and zone (`ubuntusoftware.net`), its environments in order, each `protected` or
  not, and optionally the workers.dev subdomain (`gedw99`; looked up on Cloudflare where needed when absent), the
  secrets origin, the privacy URL and the sender name. Ours is one instance's file; a fork puts its own values there.
  **The default environment** is the first one listed (ours: production): the target when `--target` is absent, Worker
  `<service>`, fnox profile `default`. **Protected** (ours: production): never removed by a script and never created
  over data it had; an unprotected environment is created and removed by the Setup CLI, after typing its address.
- **The naming convention**: every fact about a target follows from the instance and its name (`deriveTarget` in
  `src/lib/deploy-targets.ts`): Worker `<service>` or `<service>-<name>`, address `<worker>.<domain>`, D1
  `<worker>-db`, KV `<worker>-kv`, queues `<worker>-<queue>`, sender `<senderName> <<service>@<address>>`, vault folder
  `Projects/<worker>`. Adding an environment is adding a name to the instance (plus its fnox profile).
  `tests/instance.test.ts` pins our instance's derived names, byte for byte.
- **The instance state**: what Cloudflare gave the instance's names, the D1 and KV ids, looked up by name and recorded
  in `instance-state/<service>.<domain>.json` by the Setup CLI (`cli/cloudflare-ids.ts`), never by hand. Kept out of
  `src/` and keyed by instance, so a fork's upstream pulls never conflict on it.
- **The Worker's own target**: `void.config.ts` sets the Worker var `REMY_ID_TARGET` to the target it was built for;
  the Worker answers by the request's host when it is one of the instance's addresses, else as that target
  (`requestSite` in `src/lib/worker-site.ts`), never as another instance's.
- **The target runner**: `cli/target.ts`, which every script that reaches a target goes through: it takes `--target`
  out, drops what the shell had, and runs the command with that target's secrets from the instance's secrets store
  (with ours: from Sigillo when the keychain holds its tokens, else under the target's fnox profile).
- **The instance file**: `remy-id.instance.json`, one Remy ID installation's settings (service, domain,
  environments, secrets store), from which every name follows. The `remy-id` binary finds it by `--instance
  <path>`, then `REMY_ID_INSTANCE`, then the current folder and each folder above it, then a checkout's own; run
  from a checkout it is always that checkout's file. Its state (`instance-state/`) and the env store's `.remy-id/`
  live beside it.
- **`remy-id init`**: writes a starter instance file, from flags or questions in a terminal; the first command a
  stranger runs.
- **Setup CLI**: `bun run setup <item>` and `bun run doctor` (also "the setup wizard"). `bun run setup -- --target
  <name>` is **the walk**: from nothing to fully set up on that target (bare `bun run setup` prints help). **Remove-all**: `bun run setup -- --remove-all`, every item's
  remove, newest first, then the **nothing-left check**. **From nothing**: the whole cycle, remove-all then the walk
  (`bun run setup:selftest -- --from-nothing`). **Admin CLI**: `bun run admin`.
  **Void CLI**: `void …`, Void's own. Every other `bun run` command is a **script**, not a CLI.
- **The preflight**: `bun run preflight -- --target <name>` (`remy-id preflight`), one harmless read per Cloudflare
  permission the walk needs (`cli/preflight-checks.ts`, `cli/cloudflare-permissions.ts`), naming what is missing with a
  link to Cloudflare's token form; the walk's first step and self-host's. **The Cloudflare login**: the OAuth login
  `wrangler login` (or `cf auth login`) left on this computer, which the env store's runner uses when
  `CLOUDFLARE_API_TOKEN` isn't set (`cli/cloudflare-login.ts`).
- **The `remy-id` binary** (also "the binary"): `cli/remy-id.ts` compiled per OS by `bun run build:cli`, with the
  operator commands (`setup`, `doctor`, `admin`, `smoke`, `logs`, `deploy`) and no checkout needed, except where Void
  still runs from source. **A release**: a `vX.Y.Z` tag, whose GitHub Release carries the binaries, `SHA256SUMS` and
  its `CHANGELOG.md` section.
- **The contract**: the oRPC procedures in `src/contract/`; every capability is one. **Surfaces**: the three ways to call
  it, the Web pages, the CLIs and MCP. **Scope**: a procedure's access rule (`src/lib/scopes.ts`).
- **The gate**: `bun run check` (format, lint, typecheck, tests); every deploy runs it first. **Smoke**: `bun run smoke`
  (`-- --target staging` for staging), the live checks after a deploy.
- **The shared surface**: what other apps use (next section). **The client library**: `clients/`, what apps install.
  **Notices**: security events Remy ID pushes to an app's events URL.
- **The audit door**: the middleware in `src/app/rpc.ts` that writes a write procedure's audit row before it runs.
- **Staff**: people whose email is in `ADMIN_EMAILS` (**the bootstrap list**: always staff, never changed from a screen)
  or who staff added in `/admin/users` (**added staff**: `users.staff.*`, table `staff_member`); they use `/admin/*`.
  Every "is staff" decision asks **the staff check**, `isStaff` (`src/lib/staff.ts`); only lockout protections (can't
  be disabled, deleted or merged) ask `isBootstrapStaff`. **Account**: a person's own `/account`.
- **The command-line client**: the OAuth client `<worker>-cli` (setup item `cli`, `bun run setup cli`), public and
  staff-only, with which **`bun run admin login`** signs a person in through Remy ID's own OpenID Connect (loopback and
  PKCE); the CLIs then act as that person. Not Access's service token, which has the same name. **The sign-in file**:
  `.remy-id/<target>.sign-in.json` beside the instance file (0600), the person's tokens, refreshed as needed. Without a
  sign-in, the CLIs sign requests with `BETTER_AUTH_SECRET` (**the signed CLI**: automation, the walk before the client
  exists, CI).
- **`bun run mcp:connect`** (`remy-id mcp connect`): prints, or runs with `--apply`, the MCP client's own add command
  for a target. `remy-id-mcp` is a public client, so it needs nothing from the secrets store.
- **Cloudflare Access** (also "Access"): in front of Admin and the staff procedures (`bun run setup access`,
  `plans/admin-access.md`): staff sign in with Cloudflare's one-time PIN, the CLIs send the target's **service token**
  (`<worker>-cli`). **The Access check**: `src/middleware/02.admin-access.ts`, off until the Worker has its values.
- **Setup item**: something the Setup CLI sets up and removes. **Round-trip**: every setup item has an equally complete
  remove.
- **Plan**: a file in `plans/` with a status (proposed, agreed, building, parked, done).
- **Expand/contract**: how tables change (_Changing the database_ below).
- **The secrets store**: where a target's secrets live, of the kind the instance file names (`"secrets": {"store":
  …}`; `REMY_ID_VAULT=env|fnox|sigillo` picks another for one run). Staff screens say "the secrets store": the
  Worker can't see which one a CLI run used. Ours, the fnox kind, is also called **the vault**.
  - **env**, the default: the shell's environment plus `.remy-id/<target>.env` (0600) beside the instance file. A
    value a remove takes away goes to `.remy-id/<target>.removed.env` until `bun run secrets:restore` puts it back.
  - **fnox**, ours: NodeWarden read through fnox (never run two vault or fnox commands at once), or **Sigillo**
    (`https://secrets.ubuntusoftware.net`: project `remy-id` with an environment per target, project `shared`),
    picked automatically when this Mac's keychain holds its tokens.
  - **sigillo**: Sigillo only, its tokens in the keychain.

  The Setup CLI stores and removes in the one the runner read; a value removed from Sigillo is kept in the keychain
  (`sigillo-removed`) until `bun run secrets:restore` puts it back. **The move**: `bun run secrets:move` copies a
  target's values from NodeWarden into Sigillo (`-- --check` only compares).

## Wording

How Remy ID's screens, emails and staff tools read: calm, formal and clear, in our own words (no outside style guide).

- Short sentences, plain words, formal but warm. Sentence case for headings and buttons.
- No slang, jokes or exclamation marks, and never blame the person.
- An error says what happened and what to do next: "We couldn't send a sign-in code. Please try again."
- A button names its action: "Revoke access", not "OK".
- **Our terms:** "sign in" (verb), "sign-in" (noun), "sign-in code"; "app" (never "client" on public screens; admin
  pages may say "OAuth client" where staff manage clients); "account"; "administrator" on public screens; "Remy ID"
  for the service.
- **No internal names on public screens:** Worker, NodeWarden, D1, KV, JWKS, fnox, Void, oRPC.
- **On admin pages** a CLI command appears only as an instruction, in code style ("Run `bun run doctor` to compare
  the secrets store with the Worker"), never as filler ("The same checklist as bun run doctor").
- **Where words live.** Paraglide (`messages/*.json`, 27 languages, compiled by `bun run messages`) holds every word a
  person signing in reads: the public screens (`/sign-in`, `/consent`, `/account`, `/`), emails to them and errors
  they see. Staff tools (admin pages, both CLIs, the staff alert email) stay English in code, with shared staff text
  written once (`src/lib/setup-checklist.ts`, `src/lib/admin-catalog.ts`). MCP tool descriptions, log lines and
  audit event names are outside both. `tests/wording.test.ts` fails on English written into a public page or an
  internal name in its words. The `/docs` pages (`src/pages/docs/*.md`) are for developers and operators: English
  only (the owner decided 2026-12-25), written in this voice, no internal names and no paths into this repository (`tests/docs.test.ts`).

## What other apps use (the shared surface)

Every Remy app and app server depends on these. A change here changes every app: keep it backward compatible, change
the app side and the server side in the same change, and test them against each other. Releasing `clients/` (git tag
`clients-vX.Y.Z`) is the owner's.

| Piece                    | App side (`clients/`, what apps install)                                                  | Server side (`src/`, what apps talk to)                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in (OpenID Connect) | `clients/remy-id-client/src/` (Rust core), `clients/tauri-plugin-remy-id/`, `clients/js/` | `src/auth.ts`, `src/routes/.well-known/`                                                                                                  |
| App registration         | the app's setup script, with its registration credential                                  | `POST /api/clients` (`src/routes/api/clients.ts`, `src/lib/clients.ts`, `src/lib/registration-credentials.ts`), `src/lib/app-registry.ts` |
| Token checking           | `clients/remy-id-client/src/jwt.rs`                                                       | `/api/auth/jwks` (`src/lib/keys.ts`), `src/lib/token-exchange.ts` (native Apple)                                                          |
| Notices to apps          | the app's events URL                                                                      | `src/lib/security-events.ts`, `src/queues/notices.ts`                                                                                     |

Everything else in `src/` (admin pages, `/account`, the contract at `/api/rpc` and `/api/mcp`) is Remy ID's own and
is not for apps. Roles, teams and permissions stay in each app (identity only).

## Staging: deploy there first

A second Remy ID: Worker `remy-id-staging` at `https://remy-id-staging.ubuntusoftware.net`, with its own D1 (`remy-id-staging-db`), KV, queues, rate-limit namespaces, Analytics Engine dataset, sending subdomain, `ADMIN_EMAILS`, secrets (NodeWarden `Projects/remy-id-staging`, or Sigillo `remy-id/staging`) and provider pieces (its own Turnstile widget, Google client, Apple key, MCP client), all named by _the naming convention_. Test sign-in is on there.

- **Prove a change there first:** `bun run deploy -- --target staging` (ids by name → the gate → deploy → smoke), then `bun run deploy`.
- **`--target` picks the target, nothing else.** Every script and CLI works on either: `bun run <script> -- --target staging` (`setup`, `doctor`, `setup:selftest`, `admin`, `smoke`, `logs`, `register:client`, `email:*`, `secret:*`, `deploy`, `void`). The target runner (`cli/target.ts`) runs the command with the target's secrets from the instance's secrets store: with the env store, the shell's environment over `.remy-id/<target>.env`; with ours, under the target's fnox profile, always named (`fnox -P default` for production), or with the target's values from Sigillo when the keychain holds its tokens (it stops naming any required value that is missing). It drops any `REMY_ID_TARGET`, `FNOX_PROFILE` or `REMY_ID_VAULT` the shell had (taking `REMY_ID_VAULT` first as that run's store), and with fnox or Sigillo any fnox-managed value; the runner (or the fnox profile) sets `REMY_ID_TARGET`, which `void.config.ts` and every CLI read. So one target's secrets never go with the other. Never set `REMY_ID_TARGET` by hand, and never add a staging-only script. `tests/deploy-targets.test.ts` fails on drift (a staging-only script, a script that skips the runner, a CLI that hard-codes a host or vault folder, a fact written by hand).
- **From nothing:** `bun run setup -- --target <name>` walks secrets store → core secrets in the store → email sending subdomain → first deploy → core secrets on the Worker → Turnstile → Google → Apple → MCP → command-line sign-in → Cloudflare Access (optional) → smoke, pausing only where a person must act. `bun run setup -- --remove-all --target <name> [--keep-data]` takes it all down again (refuses a protected environment such as production, asks for the address of any other; stored values go to `.remy-id/<target>.removed.env` with the env store, to NodeWarden's Trash, or from Sigillo into this Mac's keychain; staging's data is deleted unless `--keep-data`); Analytics Engine data can't be deleted and is reported as left.
- **Ids by name:** the deploy looks the target's D1 and KV up by name on Cloudflare (creating them for an unprotected environment, and for a protected one only from nothing: no ids recorded and no Worker), records the ids in the instance state (`instance-state/<service>.<domain>.json`, commit it when it changes) and only then runs `void deploy`. Every command needs them, not only a deploy: Void keeps an id it recorded in `void.lock.json` unless `void.config.ts` names one, so without them one target could carry the other's D1 id. A protected environment's deploy stops if its D1 resolves to another id, or is missing while its ids are recorded or its Worker exists.
- **`void.lock.json` holds whichever target ran last.** Both targets set every per-Worker key in `void.config.ts`, so neither can pick up the other's from the lock. The next production command (`bun run check`, `dev`, `deploy`) writes production back. Commit the lock only in its production state (run `bun run check` first). It stays at the root, outside the instance state: Void 1.20 reads it from there only, and it carries the email binding and sender `void email setup` wrote.
- **One deploy at a time per checkout,** with no `bun run dev` or tests running in it: Void writes one generated Cloudflare config (`.void-wrangler.jsonc`) for whichever target runs.

## Adding a procedure

The pattern every capability follows ([`plans/scopes.md`](plans/scopes.md)); `tests/unity.test.ts` and `tests/access.test.ts` fail when a step is missing.

1. **Contract.** Add it in `src/contract/` (`admin.ts`, `account.ts` or `public.ts`) with `.meta(requires("<scope>"))` or `.meta(anonymous())` from `src/contract/access.ts`. A procedure without a rule is refused at runtime. A write or destructive procedure also declares its audit target there: `.meta(requires("clients:write"), audits({ input: "clientId" }))`, or `audits({ fixed: "jwks" })`, or `audits({ self: true })` for the caller's own account. The audit door (`src/app/rpc.ts`, after `authorize`) writes its row `pending` before the handler and refuses the change when it can't, then closes it `success` or `failed` with the oRPC code. A write procedure without a target is refused at runtime, and `tests/audit-door.test.ts` fails on it.
2. **Scope.** Use one from `src/lib/scopes.ts` or add it there with its `kind` (read, write, destructive), its `holder` (`self`: every browser session holds `account:*` for its own user; `admin`: staff sessions and the signed CLI), its `bearer` policy and its consent text. `bearer` is `never` unless an MCP token may carry it; then it is `default` or `opt-in` for the connector, and `requires()` takes the tool text (hints come from the kind). Destructive scopes stay `never` unless the owner decides otherwise.
3. **Catalog row.** `ADMIN_CAPABILITIES` (an `/admin/*` area) or `SELF_CAPABILITIES` (account, public) in `src/lib/admin-catalog.ts`: label, CLI command, and `rest: null` (only `clients.register` has one, `POST /api/clients`). Scope, read-only and MCP columns are derived (`src/lib/capability-access.ts`); don't write them.
4. **Router.** Implement it on the shared `os` from `src/app/rpc.ts` (never a new `implement()` or `os.router`). Get the caller from `adminOf(context)` / `selfOf(context)`, keep domain logic in `src/lib/*` behind `runAdmin` / `runAdminAsync`, and add it to `src/app/router.ts` (`assemble`). Hand `context.audit` to domain code, which names the exact event and its words with `recordAudit(note, …)` (one row per call, the door's); `logAudit` is only for events outside a procedure (Better Auth hooks, crons).
   - **Queries** go through Void's `db` (`import { db } from "void/db"`), Remy ID's tables from `@schema`, Better Auth's from `@auth-schema`: the Drizzle query builder (relational queries where the schema has relations), `sql` with column objects for the rest, `db.batch()` for atomic work. Never a column named in a string, never `.prepare(`, no database parameter. A read where a stale answer is a hole (a disabled identity, the staff gate, grants, single-use tokens, revocations) uses `createDb(env.DB, { session: "first-primary" })`. A new table goes in `src/db/schema/` and `bun run db:generate` makes its migration.
   - **Outputs** that mirror a table come from it: `createSelectSchema(table, overrides).pick({…})` from `void/drizzle-zod` in the contract, the table from `@schema` or `@auth-schema` (always `pick`, never `omit`), plus computed fields. Overrides give a column the shape the domain code returns (times in milliseconds, JSON lists as `z.array(z.string())`).
   - **Lists page.** A list that can grow takes `PageInputSchema` and answers `pageOf(item)` (`src/contract/paging.ts`: `cursor`, `limit` up to 200, `{ items, nextCursor }`), its tool text wrapped in `pagedTool()`. The domain pages with `keyset()` from `src/lib/keyset.ts` (an indexed order whose last key is unique, never OFFSET), counts with `cappedCount()` (shown as "10,000+" at `COUNT_CAP`), and search only through an index (exact value or prefix). Pages show `Pager`; the CLI takes `--limit`, `--cursor`, `--all`. `tests/paging-contract.test.ts` fails on an unpaged list not in its short allowlist.
   - The CLI, the contract and the pages never load database code (`tests/layers.test.ts`): no `void/db` and no `.prepare(`; put what they share in a module without `void/db`. Table definitions are not database code: the contract imports `@schema` and `@auth-schema` for `createSelectSchema`. `src/auth.ts` never loads `@auth-schema` at import time (Void generates it from `src/auth.ts`): helpers that need it load inside hooks with `await import()`.
5. **Surfaces.** Pages call `rpc.<path>()` and show the action only when `can(useViewer(), scope)` (the server still decides). The CLI uses `adminRpc()` from `cli/_lib.ts` and a `bun run admin` subcommand. MCP exposure follows from a bearer scope. No REST route.
6. **Tests.** Add it to `PLAN_RULES` in `tests/access.test.ts` (and `SAMPLE_INPUT` when it takes input), then test behaviour on Void's local D1: `setupTestEnv()` from `tests/_env.ts` (Void's `createTestEnv()`, reset before each test, every test inside `t.run()`), callers from `tests/_callers.ts`, Better Auth over HTTP with `authWorld(fx, …)` from `tests/auth-harness.ts`, sent mail through `Mailbox` (`void/email/testing`). No `vi.mock` of `void` or `void/email`.

Who holds which scope: anonymous, none. A browser session holds `account:*`, plus every admin scope when its email is staff (the staff check). A command-line sign-in (`bun run admin login`) holds every admin scope while its person is staff, and nothing else. The signed CLI holds every admin scope. Legacy HMAC holds only `clients:write`, and only on `POST /api/clients`. A registration credential (`src/lib/registration-credentials.ts`) holds `clients:write` there too, for `clients.register` of its one client only. An MCP token holds its scopes ∩ bearer scopes ∩ what `remy-id-mcp` is registered for now (`bun run setup mcp -- --grant <scope>` / `--revoke <scope>`), and only for staff.

## Changing the database

Remy ID is built for 1M users. On D1 a migration runs before the new code goes live, in one transaction, and a rollback never undoes it. So tables change by **expand/contract**: add a nullable column or a new table, backfill it in batches of about 1,000 rows from a job (`src/crons/`, or a Workflow loop), switch reads to it, and drop the old column in a later deploy. **Never rename or retype a column in place.** drizzle-kit changes a type, default or `NOT NULL` by rebuilding the table, which copies every row, and Void copies every table that hangs off it too (`docs/reference/cli/database.md`, "Table rebuilds on D1"). `tests/migrations.test.ts` enforces this. It fails on any new migration that rebuilds or copies a table, drops or renames a table or column, or runs `UPDATE`/`DELETE` without a `WHERE`. A migration that has to do one anyway (a table that stays small, or the late drop) carries `-- remy-id:allow-rebuild <reason>` on its own line, plus Void's `-- void:allow-destructive`.
