# CLI ↔ Web ↔ MCP alignment audit

Status: **done** — 2026-12-23. D1–D12 decided and built; the two open items moved to [scopes.md](scopes.md) (D9 `account.*` procedures, the rest of D10's smoke checks). Kept as the decision record the code cites.

Goal: every admin capability is the **same capability with the same name, labels, status words and
data** on all three surfaces, driven from one source of truth so they cannot drift. `setup` is
already aligned (`src/lib/setup-checklist.ts` → CLI `bun run doctor`, Web `/admin/setup`, MCP
`setup_status`). This document audits everything else (state as of 2026-12-23, before this pass) and
lays out the plan.

Surfaces:

- **Web**: `/admin/*` pages and `/account`.
- **REST**: `src/routes/api/*.ts`. Other Remy apps and `bun run register:client` may call these, so they
  must keep working unchanged.
- **oRPC**: `src/contract/index.ts` + `src/app/router.ts`, served at `/api/rpc` (session cookie).
- **CLI**: `bun run <script>`.
- **MCP**: `/api/mcp` (admin-only, OAuth 2.1 bearer or admin session); must stay **read-only**.

## 1. Capability matrix (before)

`—` = does not exist.

| #   | Capability                                       | Web                                                    | REST                                            | oRPC            | CLI                                                   | MCP            |
| --- | ------------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------- | --------------- | ----------------------------------------------------- | -------------- |
| 0   | Setup status                                     | `/admin/setup` via `rpc.setup.status`                  | —                                               | `setup.status`  | `bun run doctor` / `bun run setup`                    | `setup_status` |
| 1   | List OAuth clients                               | `/admin/clients` → `GET /api/clients`                  | `GET /api/clients` (admin session)              | —               | —                                                     | —              |
| 2   | Register client (web/native/service)             | "Register client" form → `POST /api/clients`           | `POST /api/clients` (admin session **or** HMAC) | —               | `bun run register:client` (HMAC, web type only)       | n/a (mutation) |
| 3   | Edit client fields (name, URIs, scopes, consent) | **no UI**                                              | `PATCH /api/clients`                            | —               | only by re-POSTing via `register:client` (upsert)     | n/a            |
| 4   | Enable / disable client                          | "Disable"/"Enable" → `PATCH {disabled}`                | `PATCH /api/clients`                            | —               | —                                                     | n/a            |
| 5   | Staff-only policy                                | "Staff only"/"Open to all" → `PATCH {staffOnly}`       | `PATCH`, or `staffOnly` on `POST`               | —               | — (and `register:client` silently resets it, see M12) | n/a            |
| 6   | Rotate client secret                             | "Rotate secret" → `PATCH {rotate:true}`                | `PATCH {rotate}` or `POST {rotate}`             | —               | `bun run register:client -- --rotate`                 | n/a            |
| 7   | Integration snippet (genericOAuth)               | "Setup snippet" (client-side only)                     | —                                               | —               | —                                                     | —              |
| 8   | List users + session counts                      | `/admin/users` → `GET /api/users?q&limit`              | `GET /api/users`                                | —               | —                                                     | —              |
| 9   | Revoke all sessions of a user                    | "Revoke sessions" → `POST {action:"revoke_sessions"}`  | `POST /api/users`                               | —               | —                                                     | n/a            |
| 10  | List / filter audit log + 24h summary            | `/admin/audit` → `GET /api/audit?category&outcome&q`   | `GET /api/audit`                                | —               | —                                                     | —              |
| 11  | Prune audit log                                  | "Prune >90d" → `POST {action:"prune",days:90}` (fixed) | `POST /api/audit` (days 1–3650, default 90)     | —               | —                                                     | n/a            |
| 12  | List signing keys                                | `/admin/keys` → `GET /api/keys`                        | `GET /api/keys`                                 | —               | —                                                     | —              |
| 13  | Retire signing key (25h grace)                   | "Retire (25h grace)" → `POST {action:"retire"}`        | `POST /api/keys`                                | —               | —                                                     | n/a            |
| 14  | Prune expired keys                               | "Prune expired (n)" → `POST {action:"prune"}`          | `POST /api/keys`                                | —               | —                                                     | n/a            |
| 15  | Who am I (`me`)                                  | `/account`, `/admin/setup` → `GET /api/me`             | `GET /api/me`                                   | — (schema only) | —                                                     | —              |
| 16  | Public auth config                               | `/sign-in` → `GET /api/config`                         | `GET /api/config` (public)                      | —               | `bun run smoke` (raw fetch, own type)                 | —              |
| 17  | App launcher                                     | `/account` → `GET /api/apps`                           | `GET /api/apps` (public)                        | —               | —                                                     | —              |
| 18  | My connected apps (grants) list / revoke         | `/account` → `GET`/`DELETE /api/grants`                | `GET`/`DELETE /api/grants` (signed-in user)     | —               | —                                                     | —              |
| 19  | My sessions / profile                            | `/account` → Better Auth client                        | Better Auth (`/api/auth/*`)                     | —               | —                                                     | —              |

Rows 15–19 are **user self-service**, not admin: they are out of scope for MCP (admin-only) and the
admin CLI, but listed so nothing is forgotten.

## 2. Mismatches found

Transport and types

- **M1** Admin pages talk ad-hoc REST and re-declare response types per page (`OAuthClientItem`,
  `AdminUserItem`, `AuditEvent` with optional fields, `JwksKeyItem`). Server shapes live inline in the
  route files. Nothing ties Web, REST and (future) CLI/MCP to one schema.
- **M2** The admin guard is copy-pasted 4× (`requireAdmin` in users/audit/keys, `requireBrowserAdmin`
  in clients). MCP uses different wording: 401 `"Authentication required"` and 403 `"Admin access
  required (email must be in ADMIN_EMAILS)."`, where REST says `"Sign in required"` and `"Admin access required"`.
- **M3 (blocker)** `/api/mcp` builds `new McpRegistrar(router)` **without a filter**. `@orpc/mcp`
  exposes _every_ procedure in the router as a tool (it falls back to `path.join("_")` for the name). So
  adding any mutation procedure to the router would publish it over MCP. A read-only filter has to land
  before any admin procedure does.
- **M4** Field naming differs by verb: `POST /api/clients` returns snake_case
  `client_id`/`client_secret`/`already_exists`/`rotated`; `PATCH` returns camelCase `client` plus
  snake_case `client_secret`; everything else is camelCase.
- **M19** `MeResponseSchema` is in the contract but only REST serves it; `/api/config` has no schema at
  all, and `cli/check-live.ts` re-declares its type.

Words and labels

- **M5** "admin" vs "staff" for the same thing (an email in `ADMIN_EMAILS`): `isAdmin`/`adminUsers`
  fields, a users summary card labelled **"Staff"** that shows `adminUsers`, a **"Staff"** badge,
  `staffOnly` client policy, `staff` token claim. Audit category `admin` really means "not `auth.*`",
  so user-initiated `grant.revoked` counts as "admin".
- **M6** The audit outcome has three vocabularies on one page: filters "Success"/"Failure", row
  badges "OK"/"Failed", summary "Succeeded"/"Failed". The fallback actor label is `"cli/admin"`, but the
  HMAC CLI writes `actorEmail = "cli/hmac"`. The fallback only shows for `null` actors, such as
  Turnstile failures, which have nothing to do with the CLI.
- **M7** The audit action namespace is inconsistent: `client.*`, `user.sessions_revoked`,
  `grant.revoked`, `keys.retired`/`keys.pruned` (plural), `audit.pruned`, `auth.*`. Renaming would
  break history and filters, so this pass only **catalogues** them.
- **M14** The Web duplicates client-side validation with different messages from the server, e.g.
  "Service clients require at least one narrow scope (e.g. workforce:sync)." vs the server's "Service
  clients must declare at least one narrow scope.".
- **M20** Pages show the raw `await res.text()` JSON blob as the error message.

Behaviour

- **M8** `keys.retired`, `keys.pruned` and `grant.revoked` are logged without request meta
  (ip/country/UA). Every other admin action includes it.
- **M9** `keys.retire` does not check that the key exists. An unknown `keyId` is a silent no-op that
  still logs `keys.retired` and returns 200. `keys.prune` logs even when it removes 0 keys and returns no
  count, while `audit.prune` returns `deleted`.
- **M10** After "Retire" on the newest key, its badge stays **Active**. The newest non-expired key is
  always labelled active, even with `expiresAt` set. The Web notice says "Scheduled 25h grace-period
  retirement" but nothing visible changes.
- **M11** Silent caps. The audit 24h summary and search only see the latest 250 rows, so the summary
  undercounts above 250 events/day. The users list loads at most 500 users, so `summary.totalUsers` and
  `adminUsers` stop at 500.
- **M12 (security-relevant)** `POST /api/clients` on an existing `clientId` without `rotate` re-applies
  the schema defaults: `staffOnly=false`, `skipConsent=true`, default scopes. So
  `bun run register:client` against an existing **staff-only** client silently opens it to all users.
  On the Web, creating a client with an existing id silently updates it ("Saved OAuth client") instead
  of failing.
- **M13** `PATCH /api/clients` can edit name/redirectUris/postLogoutRedirectUris/scopes/
  clientCredentialsScopes/skipConsent, but there is no Web UI and no CLI for it: curl only.
- **M15** `register:client` is web-type only and derives redirects from `*.gedw99.workers.dev`
  (app-specific). It hard-codes the default scopes and authenticates with HMAC over
  `BETTER_AUTH_SECRET`: the only admin path that bypasses `ADMIN_EMAILS` (actor `cli/hmac`). It also
  writes the target app's NodeWarden folder and Worker secrets, which no other surface does (that is
  fine; it is a CLI-only deployment helper).
- **M16** "Revoke sessions" deletes Better Auth `session` rows only. OAuth access/refresh tokens already
  issued to apps survive. Grant revoke, by contrast, deletes the tokens and the consent.
- **M17** The launcher (`/api/apps`) lists staff-only clients to everyone: non-staff users see a tile
  and then get 403 at `/oauth2/authorize`.
- **M18** `setup.status` returns `mcp.tools: ["setup_status"]`, hard-coded in `router.ts` (owned by the
  setup session). It goes stale as soon as more read-only tools are exposed.
- **M21** The Web prune is fixed at `AUDIT_RETENTION_DAYS` (30 days since 2026-12-24, the nightly job's too); the
  server accepts 1–3650.
- **M22** The setup checklist's `mcp` row says "register one in /admin/clients"; there is no CLI
  equivalent (`bun run setup mcp` only prints instructions).
- **M23** There is no CLI for any admin read (clients/users/audit/keys) and no CLI auth path except the
  HMAC on `POST /api/clients`.

## 3. Implementation plan (ordered)

1. **Shared SSOT `src/lib/admin-catalog.ts`** (like `setup-checklist.ts`): admin areas (nav label,
   page), a **capability table** (id, area, label, read-only flag, oRPC path, MCP tool, CLI command,
   REST route), and the status words and labels for client status/access/type, key status, audit
   category/outcome and the user role. Shared error messages go in `src/lib/admin.ts` (`AdminError`,
   `ADMIN_MESSAGES`).
2. **Extract domain logic** from the routes into `src/lib/{clients,users,keys,grants,apps}.ts` and an
   audit prune helper. REST routes become thin wrappers with **identical** responses: same status
   codes, field names (including the snake_case of M4) and audit action names.
3. **Contract** `src/contract/admin.ts`: zod schemas shared with REST validation, plus procedures for
   rows 1–14. Read-only ones carry `mcp.tool({ annotations: { readOnlyHint: true } })`. Spread into
   `contract` with a one-line additive edit.
4. **MCP read-only filter** in `src/routes/api/mcp.ts`: register only procedures whose `mcp.tool` meta
   says `readOnlyHint: true`. This lands **with** step 5 (fixes M3).
5. **Routers** `src/app/routers/*.ts`: an admin middleware that runs the same `isAdminEmail` check,
   rejects a foreign `Origin` on mutations (parity with REST) and passes request meta for audit. Added
   to `router` with a one-line additive edit.
6. **Web**: admin pages switch to `rpc.*` (typed by the contract), map oRPC error codes to
   signed-out/forbidden, and take action/status labels from the catalog (no visual redesign).
7. **CLI** `bun run admin <area> <action>` (`cli/admin.ts`): uses `createRpcClient` with a session
   cookie from `bun run admin login` (email OTP). That is the same auth semantics as the Web (session +
   `ADMIN_EMAILS`), so no server auth change. Help text is generated from the capability table.
8. **Invariant tests**: catalog ⇔ contract procedures; read-only ⇔ MCP tool; MCP filter rejects every
   mutation; every CLI command is dispatched; labels cover every status word; `package.json` has the
   scripts.
9. **Decisions left to the owner** (below). They are not changed in this pass because each one alters
   behaviour, auth semantics or files owned by another session.

## 4. Decisions needed (not changed in this pass)

- **D1 CLI auth in production.** `bun run admin login` uses email OTP. In production Turnstile guards
  `/email-otp/send-verification-otp`, so the CLI cannot get a code without a browser. Options:
  (a) also accept an OAuth 2.1 bearer on `/api/rpc`, the exact semantics `/api/mcp` already has, which
  makes CLI auth = MCP auth (recommended); (b) accept the `register:client` HMAC on `/api/rpc` (bypasses
  `ADMIN_EMAILS`, not recommended); (c) paste a browser session cookie via `REMY_ID_SESSION_COOKIE`
  (works today, clunky). The CLI supports (c) now. Note: during this pass Turnstile also became
  enforced on the **local** dev server, so OTP login from the CLI fails locally too.
- **D2 (M12)** Make a re-POST of an existing client keep its `staffOnly`/`skipConsent`/scopes unless
  they are explicitly sent. Recommended (security), but it changes `POST /api/clients` behaviour.
  → **Done** (§6).
- **D3 (M18)** `setup.status.mcp.tools` should come from the contract (`MCP_TOOL_NAMES` exported by
  `src/lib/mcp-tools.ts`). It is a one-line change in the setup-owned part of `router.ts`.
- **D4 (M10/M9)** Key status semantics: should a key with a future `expiresAt` show **Retiring** even if
  it is the newest? Should retire 404 on an unknown key and prune report a count? → **Done** (§6).
- **D5 (M16)** Should "Revoke sessions" also delete the user's OAuth access/refresh tokens?
  → **Done** (§6).
- **D6 (M17)** Should the launcher hide staff-only apps from non-staff? → **Done** (§6).
- **D7 (M11)** Should audit summary/search and the users summary run in SQL instead of over capped
  in-memory windows? → **Done** (§6).
- **D8 (M22)** Should the setup `mcp` row point at `bun run admin clients register -- --staff-only`? It
  lives in the setup-owned `setup-checklist.ts`.
- **D9 Self-service rows 15–19** (`/account`: me, apps, grants). The logic is now shared in
  `src/lib/{apps,grants}.ts`, but the page still uses REST. Should we add user-scoped `account.*`
  procedures (never MCP tools) and switch `/account`? (`/admin/setup` also reads `/api/me`, and that page
  belongs to the setup session.)
- **D10 Smoke check.** After the next deploy, `bun run smoke` could assert that an anonymous
  `rpc.clients.list` returns UNAUTHORIZED and that `tools/list` has exactly the catalog's MCP tools. Not
  added yet, because production returns NOT_FOUND for `clients.*` until the deploy happens.
  → **Partly done** (§6): `bun run deploy` now runs `bun run smoke` after `void deploy` succeeds.

## 5. Status after this pass

| Capability                  | Web                        | REST (unchanged contract) | oRPC                   | CLI                                       | MCP                            |
| --------------------------- | -------------------------- | ------------------------- | ---------------------- | ----------------------------------------- | ------------------------------ |
| Setup status                | `rpc.setup.status`         | —                         | `setup.status`         | `bun run doctor`                          | `setup_status`                 |
| List clients                | `rpc.clients.list`         | `GET /api/clients`        | `clients.list`         | `bun run admin clients list`              | `clients_list`                 |
| Register client             | `rpc.clients.register`     | `POST /api/clients`       | `clients.register`     | `bun run admin clients register`          | n/a                            |
| Update client fields        | (no UI yet)                | `PATCH /api/clients`      | `clients.update`       | `bun run admin clients update`            | n/a                            |
| Disable / Enable            | `rpc.clients.update`       | `PATCH`                   | `clients.update`       | `bun run admin clients disable\|enable`   | n/a                            |
| Staff only / Open to all    | `rpc.clients.update`       | `PATCH`                   | `clients.update`       | `bun run admin clients staff-only\|open`  | n/a                            |
| Rotate secret               | `rpc.clients.update`       | `PATCH` / `POST rotate`   | `clients.update`       | `bun run admin clients rotate`            | n/a                            |
| Delete (disabled only, D12) | `rpc.clients.delete`       | —                         | `clients.delete`       | `bun run admin clients delete <id> --yes` | `clients_delete` (destructive) |
| List users                  | `rpc.users.list`           | `GET /api/users`          | `users.list`           | `bun run admin users list`                | `users_list`                   |
| Revoke sessions & tokens    | `rpc.users.revokeSessions` | `POST /api/users`         | `users.revokeSessions` | `bun run admin users revoke-sessions`     | n/a                            |
| List audit events           | `rpc.audit.list`           | `GET /api/audit`          | `audit.list`           | `bun run admin audit list`                | `audit_list`                   |
| Prune audit                 | `rpc.audit.prune`          | `POST /api/audit`         | `audit.prune`          | `bun run admin audit prune`               | n/a                            |
| List keys                   | `rpc.keys.list`            | `GET /api/keys`           | `keys.list`            | `bun run admin keys list`                 | `keys_list`                    |
| Retire key / Prune expired  | `rpc.keys.retire\|prune`   | `POST /api/keys`          | `keys.retire\|prune`   | `bun run admin keys retire\|prune`        | n/a                            |

How it stays aligned:

- **SSOT** `src/lib/admin-catalog.ts`: areas (nav labels, page titles and descriptions), the capability
  table (label, oRPC path, MCP tool, CLI command, REST route) and every status word with its label
  (client status/access/type/save outcome, key status, audit category/outcome, user role, defaults such
  as the 90-day retention and the default scopes). The Web nav (`AdminNav`), page headers, buttons and
  badges, the CLI help/badges and the MCP tool names all read from it.
- **One implementation**: `src/lib/{clients,users,keys,grants,apps}.ts` plus `audit.ts`
  (`pruneAuditLogged`). REST routes are thin wrappers that keep their historical response shapes
  (verified byte-identical against the local dev server). oRPC procedures (`src/app/routers/*`) call
  the same functions.
- **One schema**: `src/contract/admin.ts` zod schemas validate both REST bodies and oRPC inputs.
- **One guard**: `adminOnly` (oRPC) and `requireRestAdmin` (REST) both run `isAdminEmail` with the
  shared `ADMIN_MESSAGES`. oRPC mutations also run `sameOrigin`, the same rule as REST.
- **MCP read-only by construction**: `/api/mcp` registers only procedures tagged
  `mcp.tool({ annotations: { readOnlyHint: true } })` (`src/lib/mcp-tools.ts`).
- **Invariant tests** `tests/admin-alignment.test.ts`: catalog ⇔ contract, read-only ⇔ MCP (with a
  real `McpServer` registration, also proving that the unfiltered registrar would leak mutations),
  CLI table ⇔ catalog, package.json scripts, the guard on every admin procedure (anonymous →
  UNAUTHORIZED, non-admin → FORBIDDEN), foreign-Origin mutations → FORBIDDEN, shared validation
  messages, key status words and error mapping.

Mismatch status:

- Fixed: **M1**, **M2** (one guard and message set; the MCP door's own 401/403 wording is unchanged),
  **M3**, **M6** (Success/Failure everywhere; no-actor label "anonymous"), **M8** (keys and grant
  events now record request meta), **M13** (CLI `clients update`), **M14** (the Web no longer duplicates
  server validation), **M20**, **M21** (retention is a catalog constant), **M23**.
- Mitigated: **M4**: the oRPC contract is camelCase (`clientId`, `clientSecret`, `outcome`); REST keeps
  its legacy shape. **M5**: humans see "Staff" everywhere (`USER_ROLE_LABEL`, `CLIENT_ACCESS_LABEL`);
  JSON field names are unchanged. **M7**: action names catalogued in `AUDIT_ACTIONS`, not renamed.
  **M12**: `bun run admin clients register` refuses an existing id and points to `clients update`;
  REST/Web behaviour is unchanged (D2). **M15**: `register:client` uses the shared default scopes.
- Fixed in the second pass (§6): **M9/M10** (D4), **M11** (D7), **M12** server side (D2), **M16**
  (D5), **M17** (D6).
- Open (decisions above): **M18** (D3), **M19** `me`/`config` (D9), **M22** (D8).

## 6. Decisions taken (second pass, 2026-12-23)

The owner asked for the remaining gaps to be fixed with the recommended option. Each decision below
says what changed and why. Tests: `tests/admin-decisions.test.ts` runs the real SQL against an
in-memory SQLite database built from the D1 migrations.

- **D2 (M12) Re-registering keeps the policy.** `RegisterClientInputSchema` no longer gives
  `applicationType`, `scopes`, `clientCredentialsScopes`, `skipConsent` or `staffOnly` a zod default,
  so "not sent" and "sent" can be told apart. Creating a client fills omitted fields from
  `REGISTER_CLIENT_DEFAULTS` (`src/contract/admin.ts`; same values as before: web, the default user
  scopes, skipConsent on, open to all). A re-sync **or rotate** of an existing `clientId` keeps the
  stored type, scopes, skipConsent and staff-only policy unless the caller sends them. An empty
  `scopes`/`clientCredentialsScopes` list counts as "not sent". A different `applicationType` on an
  existing client is rejected with 400: re-registering used to silently turn a native client into a web
  client without a secret. An explicit `staffOnly` is now applied on rotate too, so `bun run setup mcp`
  (`staffOnly: true, skipConsent: true, rotate`) keeps working and also fixes the policy when it rotates.
  `bun run register:client` no longer sends scopes or skipConsent, so running it again never re-opens a
  staff-only client or turns consent back off. The REST response shapes (`client_id`, `client_secret`,
  `already_exists`, `rotated`, status 201/200) are unchanged. The Web "Register client" form now refuses
  an id that already exists, like the CLI does, and points to the row buttons or
  `bun run admin clients update`. Its notice uses the save outcome label ("Created OAuth client …").
- **D4 (M9/M10) Key labels are true.** The status now comes from `expiresAt` alone: **Active** (no expiry
  scheduled), **Retiring** (expires in the future), **Expired** (in the past). A separate `signing`
  flag (badge **Signing**, `KEY_SIGNING_LABEL`) marks the key Better Auth signs new tokens with: the
  newest unexpired key, as in the jwt plugin's `getLatestKey`. So retiring the newest key shows
  **Retiring + Signing**. It keeps signing until it expires; then Better Auth mints a new key on the
  next sign, so this never leaves Remy ID without a signing key (`KEY_SIGNING_HINT` says so on the Web
  and in the CLI). Before, an older key with no expiry was labelled "Retiring" although nothing was
  scheduled; it is now Active, without the Signing badge. `keys.retire` returns 404 for an unknown key
  and 400 for a key that is already retiring or expired. Before, re-retiring pushed the expiry out again
  and could even bring an expired key back to life. `keys.prune` returns `pruned` (additive field on
  REST and oRPC), and its audit detail gives the count.
- **D5 (M16) Revoke sessions also revokes app tokens.** `users.revokeSessions` and `POST /api/users`
  now delete the user's Better Auth sessions **and** every `oauthAccessToken` and `oauthRefreshToken`
  row for that user. The response gains `sessions`, `accessTokens` and `refreshTokens` counts
  (additive), and the `user.sessions_revoked` audit detail records them. Consents are kept: the plan
  only asked about tokens, and keeping consent means the next sign-in does not ask again. JWT access
  tokens (issued when a client asks for a `resource`, e.g. MCP clients) are stateless, so they stay
  valid until they expire (1 hour by default). Their refresh tokens are deleted, so they cannot be
  renewed. The label is now **"Revoke sessions & app tokens"** (catalog, so Web button, CLI help and
  output match). `USER_REVOKE_EFFECT` is the Web confirmation text (new: the button now asks first) and
  is printed by the CLI. The users list shows an "N app tokens" badge (`appTokens`, additive), and the
  button stays enabled for a user who has app tokens but no browser session.
- **D6 (M17) Launcher hides staff-only apps from non-staff.** `/api/apps` reads the session and lists
  staff-only clients only when the email is in `ADMIN_EMAILS`, the same `isAdminEmail` check as the
  `/oauth2/authorize` gate. Anonymous and non-staff callers do not see them, and
  `listLauncherApps(db)` hides them by default. The response now sends `cache-control: no-store`,
  because it depends on the session.
- **D7 (M11) Exact counts.** `listUsers` and `listAudit` count, filter and search in SQL over the whole
  table (`COUNT(*)`, `json_each` for the `ADMIN_EMAILS` list, `instr()` matching), so there is no
  250-row or 500-row window. The audit category/outcome rules are written once as `AUTH_ACTION_PREFIX`
  and `FAILURE_MARKERS` and used by both `classifyAuditEvent` and the SQL, case-sensitive in both. A
  test checks that they agree. Both lists also return `matched` (additive): the page says "100 of 625
  users shown" or "100 of 538 events shown" instead of silently stopping. Page size is still
  1–250. Since 2026-12-24, for a million users, the lists page by cursor (1–200 a page,
  `src/contract/paging.ts`), counts stop at 10,000 ("10,000+"), and search goes through an index
  (an email or its start, or an id; an exact actor or target, or the start of an action) instead
  of `instr()`.
- **D10 Smoke after deploy.** `bun run deploy` now ends with `&& bun run smoke`, so a deploy that comes up
  broken fails the command. The anonymous `rpc.clients.list` → UNAUTHORIZED and `tools/list` assertions
  are not added: `cli/check-live.ts` belongs to another session.

## 7. Decisions taken (third pass, 2026-12-23): client rows and Delete

The owner chose both after the options were laid out; implemented as decided.

- **D11 Client rows: "One line + host line".** Each row on `/admin/clients` keeps its one calm line
  (`name` / `clientId · type · status · Staff only · First-party`) and gains ONE muted line saying
  where the client sends people: web → its distinct redirect host(s), comma-separated
  (`remy-workforce.gedw99.workers.dev`); native → its redirect URI(s)
  (`net.ubuntusoftware.remy:/oauth/callback`); service → its scopes (`audit:read users:read`). It is
  real text (Cmd+F finds it), cut with an ellipsis on narrow screens (full text in the DOM and the
  `title`). Full redirect/logout URIs, scopes and the actions stay under **Manage**. The line is
  computed once by `clientSummary()` in `src/lib/admin-catalog.ts`; `bun run admin clients list`
  prints the same line under each client, and `--details` adds what the Web shows under Manage.
- **D12 Delete, with safeguards.** New `clients.delete({ clientId })` (oRPC, same `sameOrigin` +
  `adminOnly` as the other client mutations), Web **Delete**, CLI
  `bun run admin clients delete <clientId> --yes`, MCP `clients_delete`. No REST route.
  - What goes: `deleteClient()` in `src/lib/clients.ts` deletes the client's `oauthAccessToken`,
    `oauthRefreshToken`, `oauthConsent`, `oauthClientResource`, `client_policy` and `oauthClient`
    rows (every table with a `clientId` in `src/db/migrations`; the client row last) and audits
    `client.deleted`. `setup.remove` for `mcp` (`deleteMcpClient`) now calls the same function, with
    its audit detail unchanged. The audit log keeps its history of the client.
  - Only a **disabled** client can be deleted: Disable is the reversible off switch, Delete is the
    cleanup. An active client is refused everywhere with the same message
    (`clientDeleteBlocker()`): "Disable <id> first — Disable is the reversible off switch; Delete is
    the cleanup." The CLI adds the disable command. The Web shows Delete only for disabled clients,
    under Manage next to Enable.
  - `remy-id-mcp` is refused (even disabled) with a pointer to `bun run setup mcp -- --remove`, which
    also clears its NodeWarden copy; the Web shows that sentence instead of a Delete button.
  - What it does is written once (`CLIENT_DELETE_EFFECT`): deletes the client with its tokens and
    consents, so everyone signed in to that app through Remy ID is signed out of it; it can't be
    undone; to bring the app back it registers again (e.g. `bun run setup:client` in its repo) and
    gets a new secret. The Web confirmation shows it and requires typing the client ID
    (`ConfirmAction confirmText`); the CLI refuses without `--yes` and prints it; the MCP tool
    description includes it.
  - MCP: `clients_delete` is allow-listed in `MCP_WRITE_TOOL_RULES` with `destructiveHint: true`, so
    MCP clients ask the person before every call. Its description says it only works on clients a
    human has already disabled (Web or CLI); Disable/Enable (`clients.update`) stay off MCP. MCP is
    therefore no longer strictly read-only: read-only tools plus `clients_delete`, `setup_remove` and
    `setup_restore`.
  - Not deleted: pending authorization codes in Better Auth's `verification` table (JSON values,
    10-minute lifetime; exchanging one fails once the client is gone) and stateless JWT access
    tokens already issued (valid until they expire). An app's own local session is the app's: it
    ends when the app next needs Remy ID (refresh, userinfo, sign-in).
  - Tests: `tests/admin-decisions.test.ts` (rows removed in every table and only for that client,
    active/unknown/MCP refused through the lib, oRPC and CLI, `--yes` required, `setup.remove mcp`
    unchanged) and `tests/admin-alignment.test.ts` (catalog ⇔ contract ⇔ MCP ⇔ CLI; `clients_delete`
    published as destructive, `clients_update` never).

## 8. Closed (2026-12-23)

Every item in §4 is settled:

- **D1** CLI auth in production: done another way — the CLI signs its requests with `BETTER_AUTH_SECRET`
  (`src/lib/admin-signature.ts`), so `fnox exec -- bun run admin …` works in production without a browser.
- **D3** `setup.status.mcp.tools` comes from `MCP_TOOL_NAMES` (`src/app/router.ts`): done.
- **D8** the setup `mcp` row runs `bun run setup mcp`, which registers the staff-only MCP client: done.
- **D9** self-service `account.*` procedures: moved to [scopes.md](scopes.md) (being built).
- **D10** the remaining smoke checks (anonymous calls refused, `tools/list` matches the catalog): moved to
  [scopes.md](scopes.md) ("Tests", smoke after deploy).
