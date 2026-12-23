# AGENTS.md — remy-id

Minimal shared OpenID Connect / OAuth 2.1 identity provider for Remy apps, following the **`remy-remotion`** pattern (**Cloudflare Workers + [Void](https://void.cloud)** + `fnox` + `mise` + `package.json` scripts).

## Core Rules

- **Everything goes through the oRPC contract — one unified architecture.** Every capability is a procedure in `src/contract/` (implemented in `src/app/`, listed in `src/lib/admin-catalog.ts`). The Web pages, the CLI (`bun run admin`, `bun run setup`, …) and MCP all call that same procedure through the typed oRPC client (`src/lib/rpc-client.ts`) or the generated `/api/mcp` tools — never a private route of their own. Add the procedure first, then wire every surface to it. No hand-written REST routes and no `fetch("/api/…")` in pages; REST paths other apps rely on (e.g. `POST /api/clients`) are served from the contract with their shape kept. Only protocol endpoints stay outside: Better Auth's OAuth/OIDC and sign-in under `/api/auth`, `/api/auth/jwks`, `/.well-known/*`, `/health`, and the `/api/rpc` and `/api/mcp` transports (both generated from the contract). Every procedure carries one access rule — a scope from `src/lib/scopes.ts`, or anyone — checked once by the shared middleware (default deny); legacy REST paths are rows of the REST face (`src/lib/rest-face-spec.ts`), which calls the router. See _Adding a procedure_ below. The alignment and unity tests fail on drift.
- **Every setup item round-trips.** Whatever the setup wizard creates (Worker secrets, NodeWarden items, the provider side in Google Cloud / Apple / Cloudflare, OAuth clients) has an equally complete remove, through `setup.remove` / `setup.restore`, the same from CLI, Web and MCP. `bun run setup:selftest` proves it.
- **Plans always say what state they're in.** Each file in `plans/` starts with `Status: **proposed|agreed|building|parked|done**` and a line on what's left; `plans/README.md` lists every plan with the same state. Close a plan in the change that finishes it: every open item is done or moved to a named active plan, never left dangling. A replaced plan is deleted. `tests/plans.test.ts` fails on drift.
- **Identity only.** Never put ReBAC, org hierarchies, team roles, or app-specific business logic in `remy-id`.
- **Never copy the old `remy-auth` prototype.** Keep this repo single-purpose and small: the screens people see are `/sign-in`, `/consent` and `/account`; staff manage Remy ID at `/admin/*` (setup, apps, clients, users, audit, keys).
- **Every command is a `package.json` script.** Run everything via `bun run <script>`.
- **Secrets come through `fnox exec --`** from NodeWarden (`Projects/remy-id` and `Shared`). Never commit `.env` or `.dev.vars`.
- **Deploy straight to Cloudflare** (`bun run deploy` → `void deploy --platform cloudflare`).
- **Run `bun run check` before deploying** (format + lint + typecheck of `src`, `cli`, `tests` + tests; `bun run deploy` runs it first and stops if it fails).
- **Email sender carries the service name:** `remy-id@ubuntusoftware.net` (because `ubuntusoftware.net` shares mail across services).
- **Use `@better-auth/oauth-provider` + `jwt({ disableSettingJwtHeader: true })`** with `disabledPaths: ["/token"]` (never the deprecated `oidcProvider` plugin removed in Better Auth 1.7).
- **Apps sign in through `clients/`.** The shared app-side client (Rust core, Tauri plugin, TS bindings) lives in `clients/` and is released by git tag `clients-vX.Y.Z`; apps supply only their ids as configuration. Its Rust side is checked by `bun run client:check` (not part of `bun run check`); see `clients/README.md`.
- **Service-to-service calls** (e.g., `remy-workforce` → `wingpost` / `hermoso`) use scoped API tokens via `fnox`, not user browser sessions.

## Adding a procedure

The pattern every capability follows ([`plans/scopes.md`](plans/scopes.md)); `tests/unity.test.ts` and `tests/access.test.ts` fail when a step is missing.

1. **Contract.** Add it in `src/contract/` (`admin.ts`, `account.ts` or `public.ts`) with `.meta(requires("<scope>"))` or `.meta(anonymous())` from `src/contract/access.ts`. A procedure without a rule is refused at runtime.
2. **Scope.** Use one from `src/lib/scopes.ts` or add it there with its `kind` (read, write, destructive), its `holder` (`self`: every browser session holds `account:*` for its own user; `admin`: staff sessions and the signed CLI), its `bearer` policy and its consent text. `bearer` is `never` unless an MCP token may carry it; then it is `default` or `opt-in` for the connector, and `requires()` takes the tool text (hints come from the kind). Destructive scopes stay `never` unless the owner decides otherwise.
3. **Catalog row.** `ADMIN_CAPABILITIES` (an `/admin/*` area) or `SELF_CAPABILITIES` (account, public) in `src/lib/admin-catalog.ts`: label, CLI command, and `rest` only for a REST-face path. Scope, read-only and MCP columns are derived (`src/lib/capability-access.ts`); don't write them.
4. **Router.** Implement it on the shared `os` from `src/app/rpc.ts` (never a new `implement()` or `os.router`). Get the caller and DB from `adminOf(context)` / `selfOf(context)`, keep domain logic in `src/lib/*` behind `runAdmin` / `runAdminAsync`, and add it to `src/app/router.ts` (`assemble`).
5. **Surfaces.** Pages call `rpc.<path>()` and show the action only when `can(useViewer(), scope)` (the server still decides). The CLI uses `adminRpc()` from `cli/_lib.ts` and a `bun run admin` subcommand. MCP exposure follows from a bearer scope. No REST route.
6. **Tests.** Add it to `PLAN_RULES` in `tests/access.test.ts` (and `SAMPLE_INPUT` when it takes input), then test behaviour on the sqlite harness (`tests/_d1.ts`, callers from `tests/_callers.ts`).

Who holds which scope: anonymous, none. A browser session holds `account:*`, plus every admin scope when its email is in `ADMIN_EMAILS`. The signed CLI holds every admin scope. Legacy HMAC holds only `clients:write`, and only on `POST /api/clients`. An MCP token holds its scopes ∩ bearer scopes ∩ what `remy-id-mcp` is registered for now (`bun run setup mcp -- --grant <scope>` / `--revoke <scope>`), and only for staff.
