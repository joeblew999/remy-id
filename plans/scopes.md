# Scopes on the oRPC contract, with the unity rule

Status: **done** — every step built. Steps 0–11 deployed 2026-12-23; step 12 (delete the 14 deprecated legacy REST
entries, keep `POST /api/clients`) done 2026-12-24 by the owner's decision, ahead of 2027-01-06 (see _What landed_).
Leftovers moved to [void-follow-ups.md](void-follow-ups.md) item 9; production MCP client re-synced with the 7
default scopes (`bun run setup mcp`); any existing connector reconnects once. Default MCP grant keeps `setup:remove` (recommended; owner may change it).

## Hard rules

1. **Unity**: every capability is one contract procedure with one access rule and one catalog row. Pages and the
   CLI use `src/lib/rpc-client.ts`; MCP tools are generated from the contract.
2. **Only protocol endpoints sit outside**: Better Auth under `/api/auth/*` (OAuth/OIDC, sign-in, sign-out, OTP,
   jwks), `/.well-known/*`, `/health`, the `/api/rpc` and `/api/mcp` transports, and `POST /api/clients` served by the
   **REST face** (a table that calls the router) — never hand-written handlers.
3. **Default deny**: a procedure without an access rule is refused at runtime and fails a test.
4. The staff-only **login** gate (`src/lib/staff-gate.ts`) stays separate from scopes.

## What bypasses the contract today (to migrate)

- Pages: `/api/me` (`layout.tsx`, `index.tsx`, `consent.tsx`, `admin/setup.tsx`); `account.tsx` uses `/api/me`,
  `/api/apps`, `/api/grants` (GET + DELETE) through a `getJson(url)` helper (a literal `fetch(` grep misses it) and
  Better Auth's client for non-sign-in work (`getSession` for the current token, `listSessions`, `updateUser`,
  `revokeSession`, `revokeOtherSessions`); `sign-in.tsx` uses `/api/config`.
- CLI: `cli/admin.ts` (`/api/me` with the cookie); `/api/config` in `cli/check-live.ts`, `cli/setup-google.ts`,
  `cli/setup-apple.ts`, `cli/turnstile.ts`; `cli/register-client.ts` (`POST /api/clients` + HMAC).
- Not remy-id: `cli/_lib.ts` fetches NodeWarden's `/api/config` — exempt by name in the drift test.
- Protocol calls that stay: `/api/auth/oauth2/public-client`, `authClient.oauth2.consent`, `signIn.*`,
  `emailOtp.*`, `signOut`, and the CLI's email-OTP sign-in/sign-out.
- External REST use: no sibling repo calls the paths directly; `remy-workforce` runs `bun --cwd ../remy-id run
  register:client`. The real external interface is that command (flags + output) plus `POST /api/clients` for old
  checkouts.
- Better Auth `disabledPaths` blocks HTTP only (server-side `auth.api.*` still works), so duplicate HTTP endpoints
  can be closed once `/account` uses the contract. Sessions live only in D1 (no cookie cache).

## Scope vocabulary (`src/lib/scopes.ts`, plain data, browser-safe)

Rule kinds: **anonymous** (anyone; fuller answer if the caller holds a scope), **self scopes** (`account:read`,
`account:write`: every browser session holds them for its own user; never on OAuth tokens, never the signed CLI),
**admin scopes**.

| Procedure                                                         | Rule / scope                          | Kind                       | MCP tool (connector default)        |
| ----------------------------------------------------------------- | ------------------------------------- | -------------------------- | ----------------------------------- |
| public.config                                                     | anonymous                             | read                       | —                                   |
| account.me                                                        | anonymous (fuller when signed in)     | read                       | —                                   |
| account.apps / grants.list / sessions.list                        | account:read                          | read                       | —                                   |
| account.grants.revoke / profile.update / sessions.revoke(+Others) | account:write                         | write                      | —                                   |
| account.setLocale ([languages.md](languages.md))                  | account:write                         | write                      | —                                   |
| setup.status                                                      | anonymous; full view needs setup:read | read                       | setup_status (default)              |
| setup.restore                                                     | setup:write                           | write                      | setup_restore (default)             |
| setup.remove                                                      | setup:remove                          | destructive                | setup_remove (default)              |
| clients.list                                                      | clients:read                          | read                       | clients_list (default)              |
| clients.register / clients.update                                 | clients:write                         | write                      | never                               |
| clients.delete                                                    | clients:delete                        | destructive                | clients_delete (opt-in)             |
| clients.credentials.list                                          | clients:read                          | read                       | clients_credentials_list (default)  |
| clients.credentials.issue / clients.credentials.revoke            | clients:write                         | write                      | never                               |
| users.list                                                        | users:read                            | read                       | users_list (default)                |
| users.revokeSessions                                              | users:revoke                          | destructive                | never                               |
| users.disable / users.enable                                      | users:disable                         | destructive                | never                               |
| users.delete                                                      | users:delete                          | destructive                | never                               |
| account.delete                                                    | account:write                         | write                      | —                                   |
| audit.list / audit.prune                                          | audit:read / audit:prune              | read / destructive         | audit_list (default) / never        |
| audit.notices                                                     | audit:read                            | read                       | audit_notices (default)             |
| keys.list / keys.retire / keys.prune                              | keys:read / keys:write / keys:prune   | read / write / destructive | keys_list (default) / never / never |

New procedures get a scope here the same way (the identity lifecycle ones above are
[identity-lifecycle.md](identity-lifecycle.md)'s; self-service ones go under `account:write`).

| Caller                                         | Effective scopes                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------- |
| Anonymous                                      | none                                                                |
| Browser session, not staff                     | account:*                                                           |
| Browser session, staff (ADMIN_EMAILS)          | account:* + all admin scopes                                        |
| Signed CLI (oRPC HMAC with BETTER_AUTH_SECRET) | all admin scopes                                                    |
| Legacy HMAC (only `POST /api/clients`)         | clients:write only                                                  |
| Registration credential (`POST /api/clients`)  | clients:write, for `clients.register` of its one client only        |
| MCP token for `remy-id-mcp`, user is staff     | token scopes ∩ bearer scopes (7 defaults + opt-in `clients:delete`) |

`oauthProvider.scopes` = OIDC scopes + the 8 bearer scopes only; "never" and self scopes are not OAuth scopes.

## Code shapes

- `src/lib/scopes.ts`: `SCOPES: Record<Scope, { kind: "read"|"write"|"destructive"; holder: "admin"|"self";
  bearer: "default"|"opt-in"|"never"; consent: string|null }>`; derived `OIDC_SCOPES`, `ADMIN_SCOPES`,
  `SELF_SCOPES`, `BEARER_SCOPES`, `DEFAULT_CONNECTOR_SCOPES`; `annotationsFor(kind)` reproducing today's hints exactly
  (read `{readOnlyHint:true, idempotentHint:true, openWorldHint:false}`, write `{readOnlyHint:false,
  destructiveHint:false, idempotentHint:true, openWorldHint:false}`, destructive `{…destructiveHint:true…}`).
- `src/contract/access.ts`: `AccessRule = { kind: "anonymous"; fullView?: Scope } | { kind: "scope"; scope: Scope }`;
  `[accessMeta, getAccessRule] = defineMeta(...)`; `requires(scope, tool?)` adds `mcp.tool({...tool, annotations})`
  only for bearer scopes (conditional tuple: tool required for bearer scopes, forbidden for "never");
  `anonymous(opts?)`.
- `src/lib/access.ts`: `Credential = anonymous | session {user, sessionId, sessionToken (server only)} | signed-cli
  {email} | legacy-hmac | user-token {userId, email, clientId, scopes}`; `effectiveScopes(credential, env)`;
  `isSameOrigin` (moved from rest-admin).
- `src/app/rpc.ts` (replaces `routers/_admin.ts` and router.ts's own `implement()`): `RpcContext { credential, env,
  request?, account?: AccountAuthPort }`; `base = implement(contract).$context<RpcContext>()`; `export const os =
  base.use(authorize)`; `export const assemble = base.router` (never call `os.router()` — it would add the
  middleware twice). `authorize`: no rule → INTERNAL; compute scopes; anonymous rule → continue; missing scope →
  anonymous UNAUTHORIZED / non-staff FORBIDDEN adminRequired / self scope without browser session UNAUTHORIZED /
  token FORBIDDEN "Missing scope: X"; CSRF for session callers on non-read procedures; continue with `{ admin?,
  self? }` read via `adminOf(context)` / `selfOf(context)` (throw INTERNAL if missing; no `as` casts).
- Account (`src/contract/account.ts`, `src/app/routers/account.ts`, merged with the place-labels work):
  `me` (MeResponse + `scopes`), `apps` (`listLauncherApps(db, { isStaff })`), `grants.list/revoke` (reuse
  `src/lib/grants.ts`), `profile.update({ name })` (trim, 1–100), `sessions.list` (D1 query in `src/lib/account.ts`:
  id, current, userAgent, ipAddress, city, region, country, network, createdAt, updatedAt — never the token; the page
  formats with `deviceLabel` / `placeLabel`), `sessions.revoke({ sessionId })` (look up token by id + userId;
  NOT_FOUND; current session → BAD_REQUEST "use Sign out"), `sessions.revokeOthers`. Better Auth writes go through an
  `AccountAuthPort { updateName, revokeSessionToken, revokeOtherSessions }` built only in `/api/rpc` for session
  callers (`getAuth(c).api.* ` with the request headers); tests use a fake.
- Public: `src/contract/public.ts` (`config`, output `ServedPublicConfigSchema`); logic `readPublicConfig(env)` in
  `src/lib/public-config.ts` (keeps the lenient schema so the CLI can read older deploys).
- **REST face (decision: a thin table, not OpenAPIHandler)** — OpenAPIHandler maps one path to one procedure (the
  legacy `POST /api/keys {action}` needs several), would force snake_case outputs on everyone, can't run the
  `${ts}.${rawBody}` HMAC first, and would be a third transport. `src/lib/rest-face-spec.ts`:

  ```ts
  export const REST_FACE = [
    { method: "POST", path: "/api/clients", rpc: "clients.register", external: true },
    { method: "GET", path: "/api/clients", rpc: "clients.list" },
    { method: "PATCH", path: "/api/clients", rpc: "clients.update" },
    { method: "GET", path: "/api/users", rpc: "users.list" },
    { method: "POST", path: "/api/users", action: "revoke_sessions", rpc: "users.revokeSessions" },
    { method: "GET", path: "/api/audit", rpc: "audit.list" },
    { method: "POST", path: "/api/audit", action: "prune", rpc: "audit.prune" },
    { method: "GET", path: "/api/keys", rpc: "keys.list" },
    { method: "POST", path: "/api/keys", action: "retire", rpc: "keys.retire" },
    { method: "POST", path: "/api/keys", action: "prune", rpc: "keys.prune" },
    { method: "GET", path: "/api/apps", rpc: "account.apps" },
    { method: "GET", path: "/api/grants", rpc: "account.grants.list" },
    { method: "DELETE", path: "/api/grants", rpc: "account.grants.revoke" },
    { method: "GET", path: "/api/me", rpc: "account.me" },
    { method: "GET", path: "/api/config", rpc: "public.config" },
  ] as const;
  ```

  `src/app/rest-face.ts`: caller (legacy HMAC on `POST /api/clients` via `verifyLegacyBodySignature` moved into
  `src/lib/admin-signature.ts`, 401 body unchanged; else session or anonymous) → input as today (query, JSON body,
  `action`, contract input schema; 400 `{ error, issues }`) → `createRouterClient(router, { context })` with typed
  closures `satisfies Record<FaceRpc, …>` → today's response shapes (register: 201 `{client_id, client_secret}` /
  `already_exists` / `rotated`; PATCH `{client, client_secret}`; others unchanged, `no-store`) → errors mapped as
  `adminErrorResponse` does; non-external entries add `Deprecation: true`, `Link: </api/rpc>;
  rel="successor-version"` and log one `legacy_rest` line. Route files become one line:
  `export const { GET, POST, PATCH } = restFace("/api/clients");`. Then trim `src/lib/rest-admin.ts`; move
  `remyIdEnv` to `src/lib/env.ts`.

- Catalog: drop `readOnly` and `mcp` from `ADMIN_CAPABILITIES` (derived in `src/lib/capability-access.ts`); `rest`
  derived from / asserted against `REST_FACE`; new `SELF_CAPABILITIES` (public._, account._; areas `account`,
  `public`, outside `ADMIN_AREAS`); `ALL_CAPABILITIES`.
- MCP and tokens: server-only Better Auth plugin (`createAuthEndpoint.serverOnly` → `getOAuthProviderApi(...)
  .validateAccessToken`) + `src/lib/bearer.ts`; `/api/mcp` accepts only client `remy-id-mcp`, audience includes
  `REMY_ID_MCP_URL` (or empty for its opaque tokens), 401 challenge with `scope=`, no Remy scopes → 401
  invalid_token, non-staff → 403; one tool registry, tools removed per request by token scopes; protected-resource
  `scopes_supported` per request = OIDC ∪ (remy-id-mcp scopes ∩ bearer scopes), no-store. `src/auth.ts`:
  `scopes` = OIDC + bearer scopes; advertised `scopes_supported` = OIDC only; one resource (MCP URL, allowed OIDC +
  bearer scopes, `resourceSeedMode: "merge"`, `resourceSeedScope: "process"`); `enforcePerClientResources: false`
  for now. `setupMcp`: sends OIDC + defaults + kept opt-ins ± `--grant/--revoke`, `skipConsent: false`; a scope change
  deletes the connector's tokens; new client state `stale`.
- Web/CLI: `src/lib/viewer.ts` (`loadViewer()` = cached `rpc.account.me()`, `can(viewer, scope)`); `account.tsx`
  fully on `rpc.account.*` (`authClient` only for `signOut`); close duplicates in `auth.ts` `disabledPaths`:
  `/update-user`, `/list-sessions`, `/revoke-session`, `/revoke-sessions`, `/revoke-other-sessions` (keep
  `/get-session`). CLI: `whoami` → `rpc.account.me()`; `cli/live-config.ts` `readLiveConfig(origin)` (rpc
  `public.config`; its `GET /api/config` fallback went in step 12) for check-live, setup-google,
  setup-apple, turnstile; `register-client` → `adminRpc().clients.register(...)` (same flags/output); `cli/setup.ts`
  `fetchLiveStatus` → typed client.

## Steps (`bun run check` green after each)

0. Preconditions: security, client delete and place labels landed; account router built from the shared `os`; move
   the sqlite D1 harness to `tests/_d1.ts`.
1. `src/lib/scopes.ts` + `tests/unity.test.ts` with ratcheting allow-lists (today's exceptions; fails on a new one
   and on a stale entry, so the lists only shrink).
2. Access meta on every procedure; `requires()` replaces hand-written MCP annotations (hints unchanged).
3. `access.ts` + `rpc.ts`; routers on the shared `os`; delete `adminOnly`/`sameOrigin`; `/api/rpc` builds session /
   signed-cli / anonymous callers; `/api/mcp` builds `user-token` callers with today's exposure (no behaviour
   change); setup.status full view from `setup:read`; tests use `asAnonymous/asSession/asSignedCli/asToken`;
   `authorize` attached exactly once per procedure.
4. `public.config` + `account.me`; switch sign-in, layout, index, consent, admin/setup, `whoami`, `readLiveConfig`;
   legacy me/config routes call the shared functions.
5. The rest of `account.*` + port + `src/lib/account.ts`; account.tsx fully on rpc; `disabledPaths`.
6. MCP exposure and catalog fields derived from the access meta (`tools/list` unchanged).
7. REST face: golden tests against the old handlers first, switch the 15 entries, re-run; move HMAC; trim
   rest-admin; `register-client` on signed rpc.
8. Consent text from `scopes.ts`.
9. Tokens carry scopes (MCP section). Deploy → `bun run setup mcp` → reconnect the connector.
10. Page gating from `viewer.scopes` (hides buttons only; the server decides).
11. Docs: AGENTS.md (vocabulary, face rule, _Adding a procedure_), README; alignment.md is closed, its D9 and D10 are
    recorded below.
12. ✅ Done 2026-12-24 (owner's decision, ahead of 2027-01-06: the last 7 days of production logs showed only Remy
    ID's own callers, the smoke test's `GET /api/me` and `cli/live-config.ts`'s `GET /api/config` fallback; no
    users). The plan was: after 14 days without `legacy_rest` hits, delete the legacy face entries except
    `POST /api/clients`. How to check: Workers logs for the `remy-id: legacy_rest` line (`door`, `rpc`, `caller`,
    `status`); any hit names the caller to move first. Then: remove the rows from `src/lib/rest-face-spec.ts`
    (keep `POST /api/clients`), their `export const { … } = restFace(…)` route files under `src/routes/api/`, the
    `rest` column values in `src/lib/admin-catalog.ts`, the matching scenarios in `tests/rest-face.test.ts` and
    `tests/goldens/rest-face.json` (re-record with `REST_FACE_RECORD=1`), the `GET /api/config` fallback in
    `cli/live-config.ts`, the `GET /api/me` check in `cli/check-live.ts` (and its `CLI_REST_CALLS` entry in
    `tests/unity.test.ts`), then set this plan to done.

## Tests

- `tests/unity.test.ts`: route files limited to `health.ts`, `.well-known/{openid-configuration,
  oauth-authorization-server,oauth-protected-resource}.ts`, `api/rpc/[...path].ts`, `api/mcp.ts`, plus one-line face
  routes matching `REST_FACE`; no ``/["'`]\/api\/(?!auth\/|rpc(?:\/|["'`]))/`` literal in `src/pages|src/components`;
  `authClient.<x>(` only `signIn.social`, `signIn.emailOtp`, `emailOtp.sendVerificationOtp`, `signOut`,
  `oauth2.consent`; no `/api/(me|config|apps|grants|users|audit|keys|clients)\b` in `cli/**` except `cli/_lib.ts`
  (NodeWarden); `REST_FACE` is `POST /api/clients` alone; every `REST_FACE.rpc` is a procedure; every procedure has a
  rule and a catalog row.
- `tests/access.test.ts`: every procedure × every caller kind; CSRF only for session callers on non-read; a
  rule-less test procedure is denied; `authorize` once per procedure.
- Account (sqlite + fake port), REST face goldens (incl. real `${ts}.${body}` signatures, error reasons, HMAC can't
  reach anything but register, no-store; other methods 405), MCP (`tools/list` follows scopes, derived hints, no
  account/public tools, discovery `scopes_supported`, 401 `scope=`), CLI `readLiveConfig` (rpc only), smoke after
  deploy (anonymous `public.config`; anonymous `account.sessions.list` → UNAUTHORIZED; `/api/auth/update-user` → 404).
  `tests/http.test.ts`: `GET /api/me` → 404 on the built Worker, `POST /api/clients` still served.

## What landed (2026-12-23)

- **Steps 0–8.** `src/lib/scopes.ts` (15 scopes, consent text, `consentFor`), `src/contract/access.ts`
  (`requires`/`anonymous` on every procedure), `src/app/rpc.ts` (`grantAccess`: effective scopes, CSRF for session
  writes, default deny; `assemble`), `public.config` and `account.*` (incl. `account.me`, `account.profile.update`),
  `src/lib/viewer.ts`, MCP exposure and catalog columns derived (`src/lib/mcp-tools.ts`,
  `src/lib/capability-access.ts`, `SELF_CAPABILITIES`), the REST face (`src/lib/rest-face-spec.ts`,
  `src/app/rest-face.ts`, goldens recorded from the old handlers), HMAC moved to `verifyLegacyBodySignature`,
  `register-client` and `whoami` on signed rpc, `cli/live-config.ts`, Better Auth's account paths closed.
- **Step 9.** `oauthProvider.scopes` = OIDC + bearer scopes (discovery advertises OIDC only); the MCP resource is
  seeded; `src/lib/bearer-plugin.ts` (server-only `remyVerifyBearer`, the provider's own validator with its resolved
  options) and `src/lib/bearer.ts`; `/api/mcp` door in `src/app/mcp-door.ts` (remy-id-mcp only, audience MCP URL or
  none, 401 `invalid_token` with `scope=`, 403 for non-staff, tools removed per request). Decision: a token acts with
  its Remy ID scopes **that remy-id-mcp is still registered for**, so `-- --revoke` works at once even on unexpired
  JWTs; and any client whose registered scopes change has its access and refresh tokens ended (R6, in
  `src/lib/clients.ts`, noted in the audit detail). `setup mcp` sends OIDC + defaults (or kept scopes) ± `--grant` /
  `--revoke`, `skipConsent: false`; new client state `stale`; protected-resource `scopes_supported` per request.
- **Step 10.** `src/lib/use-viewer.ts`; `/admin/*` and `/account` show actions only with `can(viewer, scope)`.
- **Step 11.** AGENTS.md (first rule names access rules and the face; new _Adding a procedure_), README (scopes,
  MCP connector scopes, smoke), this record.
- **From alignment.md.** D9 (`account.*` procedures, `/account` and `/admin/setup` off REST): done in steps 4–5.
  D10 (smoke after deploy): `bun run smoke` now checks anonymous `clients.list` and `account.sessions.list` →
  UNAUTHORIZED, `/api/auth/update-user` → 404, Google ID-token sign-in → 404 `ID_TOKEN_NOT_SUPPORTED` (when
  Google is on), the live MCP tools = the contract's, and the MCP 401 names `scope=` (its `GET /api/me`
  check went with step 12).
- **Unity allow-lists:** page REST calls, non-protocol `authClient` calls and hand-written routes are empty; so is the CLI
  list since step 12.
- **Step 12 (2026-12-24).** `src/lib/rest-face-spec.ts` holds only `POST /api/clients`; the route files `users`,
  `audit`, `keys`, `apps`, `grants`, `me`, `config` are gone and `clients.ts` exports only `POST`;
  `src/app/rest-face.ts` lost the deprecation headers and the `legacy_rest` log line; the catalog's `rest` is null
  except `clients.register`; `cli/live-config.ts` asks `public.config` only and the smoke test no longer probes
  `GET /api/me`; the goldens keep the 17 `POST /api/clients` scenarios.
- **Leftovers, closed:** the tests' sqlite harnesses are gone (every test is on Void's `createTestEnv()`,
  [typed-data.md](typed-data.md)); phase 2, the optional rate rule on `/api/rpc/account/*` (U5) and the known gap
  below moved to [void-follow-ups.md](void-follow-ups.md) item 9.

## Risks (with the decision)

R1 the connector may already get `invalid_target` if it sends `resource` — seeding the resource in step 9 fixes it.
R2 `setup:remove` stays a connector default. R3 `clients:write` stays off tokens. R4 `skipConsent: false` for the
connector. R5 scope-name meaning per resource: pin `remy-id-mcp` now, audience checks in phase 2. R6 narrowing scopes
breaks refresh: a scope change deletes the connector's tokens. R7 `.router()` double middleware: use `assemble`,
tested. R8 cached MCP registry: one registry, remove tools per request. U1 account router must use the shared `os`.
U2 no OpenAPIHandler. U3 CLI fallback for older deploys. U4 the browser no longer receives session tokens (security
gain). U5 Better Auth's HTTP origin check/rate limit on self-service is replaced by our CSRF check (optional
Cloudflare rate rule on `/api/rpc/account/*`). U6 `account.me` for non-browser callers returns `signedIn: false` +
scopes. U7 `/api/apps` becomes self-only. U9 unknown legacy consumers: deprecation headers, logged hits, 14 days.
U10 closing Better Auth paths: the unity test pins the allowed `authClient` calls.

## Known gap (2026-12-23)

- `bun run setup mcp` keeps an existing connector's scopes, so a default scope added later (e.g. `apps:read`) is not
  granted on re-sync; it needs `bun run setup mcp -- --grant <scope>`. Fix when it next matters: remember which scopes
  the owner revoked, and add new defaults automatically.

## Phase 2 (deferred): service client_credentials tokens on `/api/rpc`

`service-token` credential; resource `${origin}/api/rpc` with `enforcePerClientResources: true` and per-client links;
effective scopes = token scopes ∩ the client's credentials scopes ∩ service-flagged admin scopes; disable the client
to revoke, short `m2mAccessTokenExpiresIn`. The face could then accept it on `POST /api/clients` and retire the
legacy HMAC.
