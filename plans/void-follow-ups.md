# What's left after the move to Void's way

Status: **agreed** — the owner said to keep going (2026-12-24). Open: enforce the CSP once its reports are quiet;
audit at the door; two Void issues to file (owner's yes, they are public); three small cleanups (zod in
`place.ts`, `LauncherAppSchema`, the golden's key order). Takes over the open items of
[typed-data.md](typed-data.md) and the admin study's findings that stay inside the oRPC rule.

## Items

1. **Enforce the CSP.** `void.config.ts` `csp.reportOnly` is true. After a few days of production with no reports at
   `/_void/csp-report` from Remy ID's own pages (Turnstile's frame allowed), set it to false. `X-Frame-Options: DENY`
   already stops framing meanwhile (`src/middleware/03.security-headers.ts`).
2. **Audit at the door.** Today 37 `logAudit` calls sit inside domain code, after success only, and fail open
   (`src/lib/audit.ts`). Void's admin writes a pending row before the change and closes it with the outcome
   (`executeAuditedMutation`, `platform/packages/api/src/operator/audit.ts`). Here: one oRPC middleware after
   `authorize` for every write and destructive procedure (Web, CLI, MCP and the REST face at once), a target named by
   the procedure's catalog row, success or failed with the oRPC code; `logAudit` stays for `auth.*` events and the
   readable detail. A unity test fails on a write procedure without an audit target. Size: a migration and about a day.
3. **Void issues to file** (owner's yes first): `createTestEnv()` doesn't pass `email.from` the way `vp dev` does
   (`tests/_env.ts` sets `__VOID_EMAIL_FROM` meanwhile); on a fresh clone the first `void prepare` writes
   `.void/tsconfig.json` before the auth schema exists and leaves `@auth-schema` out (`postinstall` runs it twice
   meanwhile).

4. **Smaller browser bundles.** The account page no longer loads the contract (pages import only types from it; a
   layers test holds that), but `src/lib/place.ts` still brings about 59 kB of zod into it: read the place without zod.
5. **`LauncherAppSchema`** (`GET /api/apps`: `clientId`, `name`, `launchUrl`) still names its columns by hand: derive
   it from `oauthClientTable` like the other client outputs.
6. **The REST golden ignores key order** (`toEqual`): compare the serialized JSON, so a reordered output fails.

## Decided, not open

- **Env stays a parameter.** Domain code gets the Worker env from its caller (`remyIdEnv(context.env)`,
  `readStringProp`) rather than `void/env` everywhere: Void reads `src/auth.ts` in Node, where `void/env` is not
  available, and tests pass vars per world. `void/env` is used where no caller has the env (`primaryDb()`, the page
  gate).
- **The strict origin check is done:** a session's write needs an Origin, else a Referer, of this origin
  (`src/lib/access.ts`); the CLI sends Origin with a stored session.
- **Pages loading data on the server, and fate,** are a separate question (the fate study, its own plan when it lands).
