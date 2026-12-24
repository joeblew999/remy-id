# Remy ID's data layer, the way Void wants it

Status: **done** — deployed 2026-12-24. Every query in `src/` runs on Void's `db` (no `.prepare(`, no
`D1DatabaseLike`, guard tests for both and for the fresh clone); every output that mirrors a table is derived from it;
tests run on `createTestEnv()` plus a `createTestApp()` suite on the built Worker; read replicas and bookmarks on in
production. What's left moved to [void-follow-ups.md](void-follow-ups.md).

## Why

Remy ID describes the same data three times, and nothing checks two of the links:

```
Drizzle table  ╳  SQL string  ╳  hand-written zod  →  oRPC contract  →  CLI · pages · MCP
```

Domain code talks to D1 with about 160 SQL strings through a hand-made `D1DatabaseLike` (31 files), and the tests run
on a node:sqlite imitation of D1. Drift fails only at run time. The owner wants Remy ID built the way Void wants things
built now; Void's docs, issues and PRs are the reference (not Remy Sport, which has its own non-Void parts).

## Void's way (2026-12-24)

- **`void/db`**: Void's Drizzle client, typed from `@schema` (`src/db/schema.ts`), one D1 session per request.
  `setSession()` / `getBookmark()` choose where a request's first read runs and carry bookmarks across requests.
- **`void/drizzle-zod`**: validators derived from the tables. With Drizzle 1.0 (Void's draft
  [PR #1005](https://github.com/voidzero-dev/void/pull/1005), stable 2027) Void points it at `drizzle-orm/zod` and adds
  `void db upgrade`; code on `void/db` follows for free. Void's advice until then
  ([#926](https://github.com/voidzero-dev/void/issues/926)): stay on Drizzle 0.x.
- **`void/testing`**: `createTestEnv()` gives real local D1 with every migration; code that uses `void/db` runs inside
  `t.run()`, each call its own request scope.
- **Read replicas and bookmarks** (`node_modules/void/docs/guide/database/d1.md`): `database: { readReplication: true }`,
  a middleware that starts each request's session from a bookmark (cookie for pages, `X-DB-Bookmark` header for API
  clients), and primary-first sessions where a stale read is a hole.
- Void stays transport-agnostic ([#1422](https://github.com/voidzero-dev/void/issues/1422), the owner's issue): oRPC
  remains Remy ID's own layer, unchanged.

## Decision

```
@schema table  →  void/db query  →  void/drizzle-zod schema  →  oRPC contract  →  CLI · pages · MCP
```

1. **Domain code imports `db` from `void/db`**, Remy ID's tables from `@schema` and Better Auth's from `@auth-schema`
   (`userTable`, `sessionTable`, `oauthClientTable`…; `guide/auth.md` "Querying Authentication Tables"); no database
   parameter, no `D1DatabaseLike`. Drizzle as Void's `guide/database.md` shows it: the query builder, relational
   queries where the schema has relations, `sql` with column objects for what the builder can't say; never a column
   named in a string. Atomic work uses `db.batch()`.
2. **Helpers that import `@auth-schema` are loaded inside Better Auth hooks with `await import()`** (`guide/auth.md`:
   the generated schema doesn't exist yet on a fresh clone); `src/auth.ts` keeps no static import of them.
3. **Outputs that mirror a table come from it**: `createSelectSchema(table).pick({…})` from `void/drizzle-zod`, plus
   computed fields. Always `pick`, never `omit`. Command inputs stay hand-written.
4. **Sessions** (`src/middleware/00.database.ts`, scoped with Void's `paths`):
   - `/api/auth/*` (sign-in, authorize, token, Better Auth's hooks), `/api/mcp`, `/.well-known/*`: primary first.
   - `/api/rpc/*`: from the `X-DB-Bookmark` header, returned on the response; the oRPC client
     (`src/lib/rpc-client.ts`, `src/lib/db-bookmark.ts`) sends and keeps the newest (`localStorage` under a Web Lock in
     pages, in memory in the CLI). Header only: no page has a loader to read a cookie.
   - Better Auth writes on its own primary-first session and never moves the bookmark, so a procedure that reads
     `@auth-schema` tables reads the primary first.
   - Crons need nothing: Void starts every `db` operation in a job on the primary.
5. **Tests use `createTestEnv()`**: one per file, `t.reset()` between tests, env values through `vars`; Better Auth runs
   in the test process over the test D1, each request inside `t.run()`. The node:sqlite imitation (`tests/_d1.ts`) goes.
6. **Replicas on**: `database: { readReplication: true }` in `void.config.ts`.
7. **oRPC is unchanged**: contract, access rules, catalog, REST face, MCP.
8. **The CLI, the contract and the pages never load database code.** The CLI is a Bun program that calls the contract;
   constants and pure helpers it needs live in modules without `void/db` (`src/lib/grant-types.ts`,
   `src/lib/key-spec.ts`, the public config schema in `src/contract/public.ts`, …). The one CLI path that reaches D1
   while the Worker refuses requests (core secrets) runs SQL text through `void db execute` from `cli/`. A guard test
   follows the imports.
9. **No folder move for its own sake.** Void says `src/` has no special convention (`reference/structure.md`); the
   layers test, not a folder name, keeps database code out of the CLI, the contract and the pages.
10. **Inputs that map to columns are derived too**: `createInsertSchema` / `createUpdateSchema` refined per column
    (`guide/database.md` "Schema-Derived Validators"); the rest stay hand-written.

## How (fast: agents in parallel, one deploy)

| Phase | Who                    | What                                                                                                                                            |
| ----- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A     | main session           | Better Auth tables in `@schema`; the test foundation on `createTestEnv()`; the audit log moved end to end (code, outputs, tests) as the pattern |
| B     | agents, by test files  | Every test file onto the foundation. Domain code untouched: its SQL runs against the test D1 as it is                                           |
| C     | agents, by source area | Each area's queries onto `void/db`, outputs from `void/drizzle-zod`, `db` parameters and `D1DatabaseLike` gone from its files and callers       |
| D     | main session           | `00.database.ts`, the oRPC client's bookmark, crons, `readReplication: true`, guard tests, `AGENTS.md`, the gate, local proofs, one deploy      |

Phase C areas (SQL strings): settings and policy (`settings`, `policy`, `user-locale`, `dev-providers`, `setup-mcp`:
14); clients, grants, keys (21); users, sessions, account (`users`, `sessions`, `account`, `account-methods`,
`identity-merge`: 23); apps and Apple (`app-registry`, `apps`, `apple`, `apple-notifications`, `apple-relay`,
`token-exchange`: 43); lifecycle and notices (`identity-lifecycle`, `security-events`, `provider-revocations`,
`provider-revokers`: 43).

Agents never deploy or commit. Each phase ends with `bun run check` green on the whole tree.

## Also from the Void audit (2026-12-24)

Done in this plan: middleware `paths` (assets skip the Worker), report-only CSP with `frame-ancestors 'none'`, security
headers and `alwaysUseHttps`, Better Auth rate limits shared through D1 (`storage: "database"`), Void's auth client
(sign-out reloads other tabs), every env key in `src/env.ts`, `apple_notice` in `@schema`, the deploy script without
`db:generate` / `connect` and with `--require-email`.

Done in phase C: runtime `CREATE TABLE` / "ensured" flags removed (every table is in `@schema`); `void/log` instead of
`console.*`; `src/auth.ts` loads every helper that reaches `@auth-schema` inside its hooks (Void's auth guide: the
generated schema doesn't exist on a fresh clone), with `token-exchange-plugin.ts` and `apple-notifications-plugin.ts`
as the config-time halves; `postinstall` runs `void prepare` twice, because the first run on a fresh clone writes
`.void/tsconfig.json` before the auth schema exists and leaves out the `@auth-schema` alias (a Void issue to file).
Kept: the dynamic `void/email` import (Void reads `src/auth.ts` in Node, where it can't load). Still open: env read from
`void/env` instead of `readStringProp`; the hand-copied Set-Cookie in `/api/rpc` and `src/app/account-auth.ts` (the
`createTestApp()` suite shows whether Void already forwards it).

Also done: the server-side page gate (`src/middleware/02.page-gate.ts`: `requireAuth` for `/account`, staff for
`/admin/**`); `bun run db:seed` is `void db seed` with `src/db/seed.ts` (Drizzle inserts from `@schema` and
`@auth-schema`; it resets the local database first) instead of `cli/seed-local.ts`. In phase D: a thin
`createTestApp()` suite on the built Worker for headers, middleware, the doors and rate limits; CSP enforced once its
reports are quiet.

Not waiting on Void: page loaders can call the contract in-process today (#882 is about `layout.server.ts` loaders);
that move, and fate, are a separate study. Void issues to file (owner's yes): `createTestEnv()` doesn't
pass `email.from` like `vp dev` does (`tests/_env.ts` sets `__VOID_EMAIL_FROM` meanwhile); `void prepare` on a fresh
clone leaves `@auth-schema` out of `.void/tsconfig.json` until it runs again.

## Done when

- No `.prepare(`, `D1DatabaseLike` or node:sqlite imitation left; a guard test fails if `.prepare(` comes back to `src/`.
- Every contract output that mirrors a table is derived from it with `pick`.
- Replicas on in production, bookmarks carried, a local proof that a page and the CLI see their own writes.
- `AGENTS.md` "Adding a procedure" says how to add a query and a test; this plan is closed.

## Later, not in this plan

- Remy Sport has its own non-Void parts (its own Drizzle client, its own column→zod mapper, …); moving it is its own
  change, when the owner says so.
- Drizzle 1.0, when Void ships it.
