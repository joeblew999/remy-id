# What's left after the move to Void's way

Status: **agreed** — the owner said to keep going (2026-12-24). Open: enforce the CSP once its reports are quiet;
three filed Void issues to watch (#1483–#1485); the audit door's follow-ups (7); scopes.md's leftovers (9). Audit at the door (2), the three small cleanups (4–6) and
dropping the `rateLimit` table (8) are done. Takes over the open items of [typed-data.md](typed-data.md) and the admin study's findings that stay inside
the oRPC rule.

## Items

1. **Enforce the CSP.** `void.config.ts` `csp.reportOnly` is true. After a few days of production with no reports at
   `/_void/csp-report` from Remy ID's own pages (Turnstile's frame allowed), set it to false. `X-Frame-Options: DENY`
   already stops framing meanwhile (`src/middleware/03.security-headers.ts`).
2. **Audit at the door.** Done (2026-12-24), after Void's `executeAuditedMutation`
   (`platform/packages/api/src/operator/audit.ts`): `auditDoor` in `src/app/rpc.ts` runs after `authorize` on every
   write and destructive procedure (Web, CLI, MCP and the REST face at once). It writes a `pending` row (actor,
   procedure path, target, request meta) before the handler, and a failed insert refuses the change; then it closes
   the row `success`, or `failed` with the oRPC code and the caller's error. The target is the procedure's own
   declaration on the contract (`audits({ input: "clientId" })`, `{ fixed }` or `{ self }`, `src/contract/access.ts`),
   never the rest of the input. Domain code describes what it did on the call's note (`recordAudit`): one row per
   call, with the exact event (`client.disabled`) and its words; called outside a procedure (Apple's notices, crons)
   it still writes its own row, and `logAudit` stays for Better Auth's `auth.*` events. `audit_log` has `status`,
   `code` and `procedure` (migration `20261224072128_real_king_cobra`, old rows backfilled); `audit.list` adds them,
   and its outcome comes from the status. `tests/audit-door.test.ts` holds the declaration (unity) and the behaviour.
3. **Void issues, filed 2026-12-24** (watch them; drop each workaround when Void ships the fix): [#1483](https://github.com/voidzero-dev/void/issues/1483), [#1484](https://github.com/voidzero-dev/void/issues/1484), [#1485](https://github.com/voidzero-dev/void/issues/1485). `createTestEnv()` doesn't pass `email.from` the way `vp dev` does
   (`tests/_env.ts` sets `__VOID_EMAIL_FROM` meanwhile); on a fresh clone the first `void prepare` writes
   `.void/tsconfig.json` before the auth schema exists and leaves `@auth-schema` out (`postinstall` runs it twice
   meanwhile); `void deploy`'s schema drift check copies the whole project except a fixed list (`.git`, `.void`,
   `node_modules`, `dist`, `build`, …) and ignores `.gitignore`, so a 17 GB Rust `clients/target` filled the disk
   (Cargo output now goes to `build/clients-target`, `.cargo/config.toml`).

4. **Smaller browser bundles.** Done (2026-12-24): `src/lib/place.ts` reads `request.cf` with a plain check instead
   of zod, so /account's chunk went from 80.9 kB (24.8 kB gzipped) to 18.1 kB (6.2 kB gzipped). `tests/layers.test.ts`
   reads the browser build's manifest and fails when a page or component chunk carries zod.
5. **`LauncherAppSchema`** (`GET /api/apps`). Done (2026-12-24): `createSelectSchema(oauthClientTable)` picks
   `clientId` and `name`, then extends with the computed `launchUrl`, like the other client outputs.
6. **The REST golden's key order.** Done (2026-12-24): `tests/rest-face.test.ts` also compares the serialized JSON, so
   a reordered output fails; the recorded golden already had every key in order.

7. **Audit door follow-ups.** (a) Domain functions still take `actorEmail, meta` beside the note, used only when
   called without one: drop them once their direct callers pass a note. (b) `logAudit`'s events still get their
   status from words in the action (`eventStatus`): give each call site an explicit status. (c) `/admin/audit` and
   `bun run admin audit list` don't show `status`, `code` or `procedure` yet, nor filter pending rows.
8. **Done 2026-12-24:** dropped the unused `rateLimit` table (`20261224084102_quick_agent_zero.sql`) in the deploy after the Cloudflare limiters shipped. The plan was:
   (`src/middleware/00.auth-rate-limit.ts`; Better Auth's limiter is off but keeps `storage: "database"` in
   `src/auth.ts` so the running Worker still finds the table while that deploy's migrations apply): remove `storage`,
   run `db:generate`, with `-- void:allow-destructive` and `-- remy-id:allow-rebuild <reason>`.
9. **From [scopes.md](scopes.md)** (closed 2026-12-24). (a) `bun run setup mcp` keeps an existing connector's
   scopes, so a default added later needs `-- --grant <scope>`: remember which scopes the owner revoked and add new
   defaults on re-sync. (b) Optional: a Cloudflare rate rule on `/api/rpc/account/*` (U5). (c) Phase 2, service
   `client_credentials` tokens on `/api/rpc` (scopes.md _Phase 2_), when an app first needs to call Remy ID as a
   service; it would let `POST /api/clients` retire the legacy HMAC.

## Decided, not open

- **Env stays a parameter.** Domain code gets the Worker env from its caller (`remyIdEnv(context.env)`,
  `readStringProp`) rather than `void/env` everywhere: Void reads `src/auth.ts` in Node, where `void/env` is not
  available, and tests pass vars per world. `void/env` is used where no caller has the env (`primaryDb()`, the page
  gate).
- **The strict origin check is done:** a session's write needs an Origin, else a Referer, of this origin
  (`src/lib/access.ts`); the CLI sends Origin with a stored session.
- **Pages loading data on the server, and fate,** are [fate-gui.md](fate-gui.md)'s question.
