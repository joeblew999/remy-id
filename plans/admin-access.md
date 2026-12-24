# Admin behind Cloudflare Access

Status: **agreed** — the owner said go (2026-12-24) with staff proving their email by Cloudflare's one-time code
(not a Cloudflare account, not Remy ID); left: the build, after the owner turns on Zero Trust and gives the token the
Access permissions.

A second, independent lock on what staff use. Cloudflare checks who is asking at its edge, before the request reaches
the Worker. Remy ID's own staff check (`ADMIN_EMAILS`, the contract's scopes) stays exactly as it is.

## The recommendation

- Access covers **Admin pages and the staff procedures** under `/api/rpc`, on each target. Everything apps and ordinary
  people use stays public.
- Staff sign in to Access with their **Cloudflare account** (not Remy ID: it must still open when Remy ID is broken).
- The **Admin CLI and Setup CLI** pass with a **service token** per target; MCP stays outside Access.
- A **Void middleware** verifies the Access token on every covered request; the scope check runs after it, unchanged.
- One **setup item, `access`**, per target, created and removed by Cloudflare's API from the Setup CLI, with its row in
  `setup.status` on the Web, the CLIs and MCP.

## What is protected, what stays public

| Path                                               | Who uses it                                      | Behind Access                         |
| -------------------------------------------------- | ------------------------------------------------ | ------------------------------------- |
| `/admin`, `/admin/*`                               | Staff pages                                      | Yes                                   |
| `/api/rpc/{clients,users,audit,keys,apps,setup}/*` | Staff procedures: Web pages, Admin and Setup CLI | Yes                                   |
| `/api/rpc/account/*`, `/api/rpc/public/*`          | Everyone's `/account`, the sign-in page          | No                                    |
| `/sign-in`, `/consent`, `/account`                 | Everyone                                         | No                                    |
| `/api/auth/*`, `/.well-known/*`, `/health`         | Apps signing people in                           | No                                    |
| `/api/mcp`                                         | Staff MCP clients (OAuth bearer, staff only)     | No (D4)                               |
| `POST /api/clients`                                | Other apps' setup scripts (legacy HMAC)          | No (D5)                               |
| `/__void/ready`, `/_void/*`, built assets          | Void's deploy check, CSP reports, page scripts   | No                                    |
| `remy-id.<account>.workers.dev`, preview URLs      | Nobody on purpose                                | No; the middleware refuses there (D6) |

- **One list of covered paths**, in a new module beside the contract (`src/lib/admin-access.ts`), read by the setup item
  (the Access application's destinations), the middleware (`paths`) and a test. The test derives it from the contract:
  every procedure whose scope holder is `admin` sits under a covered prefix, and no `self` or anonymous procedure does,
  so a new procedure can't fall outside.
- **One prefix is mixed today:** `setup.status` is anonymous, beside staff-only `setup.remove` and `setup.restore`. Under
  Access, calling it over `/api/rpc` needs a staff session or the service token; the smoke gets the service token. MCP's
  `setup_status` tool is not affected.

## Three locks, in order

1. **Cloudflare Access** at the edge: an Allow policy for the target's staff emails, a Service Auth policy for the
   target's CLI token. Nothing else gets through.
2. **The Access check**, a Void middleware: verifies the `Cf-Access-Jwt-Assertion` token (below).
3. **The contract's scope check**, unchanged: a session whose email is in `ADMIN_EMAILS`, or the CLI's signature.

Access sits in front and never replaces the staff check: each procedure keeps its one access rule. Losing any one lock
leaves two.

## The identity provider (D1)

| Option                                      | Independent of Remy ID | Strength                                   | Setup                          |
| ------------------------------------------- | ---------------------- | ------------------------------------------ | ------------------------------ |
| **Cloudflare account** (`cloudflare` login) | Yes                    | Cloudflare's own sign-in, MFA and passkeys | None beyond adding it; API can |
| One-time PIN (`onetimepin`)                 | Yes                    | Mailbox only: the same factor as Remy ID's | None; API can                  |
| Google                                      | Yes                    | Good, if staff use Google accounts         | A second Google OAuth client   |
| Remy ID itself, as generic OIDC             | **No**                 | Adds nothing against a Remy ID compromise  | An OAuth client in Remy ID     |

**Recommendation: Cloudflare account sign-in, restricted to the account's members, with the email policy on top.** The
people who run Remy ID already deploy it with Cloudflare accounts, so they need nothing new, and the factor is
different from Remy ID's email codes. Add one-time PIN only for a staff member who isn't an account member, since the
weakest allowed method sets the strength.

**Why not Remy ID (the circularity).** If Remy ID is down, or a bad deploy breaks its sign-in, staff could not pass
Access to reach Admin and fix it. And whoever controls Remy ID could sign in to Access as any staff member, so the
second lock would open with the first.

**If Access or its sign-in is down, staff still get in:**

- deploys and rollbacks (`bun run deploy`) talk to Cloudflare's API, never through Access;
- the Admin CLI and Setup CLI use the service token, which needs no identity provider;
- last resort, `bun run setup access -- --remove` takes Access off through Cloudflare's API (it needs only the
  Cloudflare API token in the vault), and Admin is back to today's protection.

## How each caller gets through

- **Staff in a browser:** Access's sign-in once per Access session (D7), then Remy ID's sign-in as today. Two sign-ins
  by design: one at Cloudflare, one at Remy ID. When an Access session ends mid-page, a procedure call fails; the page
  says "Your staff session has ended. Please reload the page to sign in again."
- **Admin CLI and Setup CLI:** each target has its own service token, kept in the vault (`Projects/<worker>`) as
  `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`, the names Void already reads for deploy readiness checks.
  `src/lib/rpc-client.ts` adds the two headers next to the signature. Access turns them into a token carrying
  `common_name` (the client id) and no email.
- **MCP (D4):** stays outside. MCP clients sign in through Remy ID's OAuth and mostly can't send Access headers or do
  Access's browser sign-in. The bearer door already admits staff only, with scopes ∩ bearer scopes ∩ what `remy-id-mcp`
  is registered for, and destructive scopes are never bearer scopes.
- **Smoke:** sends the service token on the staff calls it makes.
- **Deploys:** unchanged. Void's readiness check (`GET /__void/ready`) isn't a covered path. If it ever is, Void reads
  the same `CF_ACCESS_CLIENT_ID`/`CF_ACCESS_CLIENT_SECRET` (`integrations/cloudflare.md`, "Cloudflare Access").

## The middleware check

A Void middleware (`defineMiddleware`, `paths` from the list of covered paths), running before the page gate
(`src/middleware/02.page-gate.ts`):

- **Verifies** the `Cf-Access-Jwt-Assertion` header with Void's own rules from `cloudflareAccess()`: RS256 with the
  team's keys (`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, cached per isolate), `iss` the team domain,
  `aud` the target's application tag, `exp` and `iat` within 30 seconds, `type: "app"`.
- **Binds the identity:** a browser token's `email` must be in `ADMIN_EMAILS` and, when a Remy ID session exists, be
  that session's email. A CLI token's `common_name` must be the target's `ACCESS_CLI_CLIENT_ID`.
- **Trusts nothing unsigned:** never `Cf-Access-Authenticated-User-Email`, never the `CF_Authorization` cookie.
- **Fails closed:** no token or a bad one gets 403 ("Remy ID's staff pages are reached through Cloudflare Access.
  Please open the page again to sign in."); keys that can't be fetched get 503 and a log line (`src/lib/log.ts`). Off
  only while the Worker has no Access values: local dev, tests, before the item is set up.
- **Runs only on covered paths**, so the sign-in traffic of 1M users never pays for it.

**Why not Void's ready-made pieces:** `cloudflareAccess()` (`void/auth/cloudflare-access`) makes Access the app's only
sign-in: every other `/api/auth/*` endpoint answers 404, and it wants the whole app behind Access. Remy ID is the
identity provider, so that can't be. `getAccessIdentity()` works only on a Void platform and is `null` on a direct
Cloudflare deploy; `void platform zero-trust` manages only projects on a Void platform. Void's verifier
(`verifyAccessJwt`) is internal and refuses tokens without an email, so service tokens fail it. Until Void exports a
verifier that accepts service tokens (an issue to file), the middleware uses `jose` (already installed through Better
Auth and Void; it becomes a direct dependency) with the same rules.

## The setup item `access`

**Set up**, `bun run setup access` (`-- --target staging` for staging), each step idempotent and by exact name:

1. Reads the Zero Trust organization (team domain) and the login method. If either is missing, it stops and names the
   one dashboard step.
2. Creates the service token `<worker>-cli` (one year, D8), the policies `<worker> staff` (Allow: the target's
   `ADMIN_EMAILS`, the chosen login method) and `<worker> cli` (Service Auth: that token), and the self-hosted
   application `<worker> staff` with the covered paths as destinations.
3. Saves the token's id and secret in the vault (`Projects/<worker>`).
4. Puts `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ACCESS_CLI_CLIENT_ID` on the Worker (`void secret put`), last, so Access
   is in front before the Worker starts insisting on it.
5. Proves it: `/admin` without a token is sent to Access; a CLI call with the token works, one without is refused.

**Remove**, `bun run setup access -- --remove`, the reverse: the Worker values first (the Worker stops insisting), then
the application, both policies and the token in Cloudflare (by exact name and recorded id), then the vault copies. The
nothing-left check lists any `<worker> staff` or `<worker>-cli` still there. Running set up again restores it.

**In the contract** (the same on the Web, the CLIs and MCP):

- `SETUP_ITEMS` (`src/lib/setup-checklist.ts`) gains `access`, with `removeVia: "terminal"` and `restoreVia: "terminal"`,
  like Turnstile, Google and Apple.
- `setup.status` gets its row. The Worker reports: values present, team keys reachable, this request came through
  Access. `bun run doctor` adds what only Cloudflare's API can see: the application, policies and token exist and match
  (destinations, the staff emails against `ADMIN_EMAILS`), and the token's expiry ("Needs attention" 30 days before).
- `setup.remove({ id: "access" })` and `setup.restore` answer `terminal` with the command.
- The walk runs it after the first deploy and the core secrets, before the smoke; remove-all removes it early (newest
  first).
- A change to `ADMIN_EMAILS` means running `bun run setup access` again; `doctor` reports the drift until then.

**Why from the terminal (D3):** for the Worker to remove it, the Worker would need a Cloudflare token able to remove its
own guard. A restore makes a new token secret that must go to the vault, which only the terminal reaches.

## Where each piece comes from

| Piece                                                    | Void                                    | oRPC contract                              | Cloudflare API (Setup CLI) |
| -------------------------------------------------------- | --------------------------------------- | ------------------------------------------ | -------------------------- |
| The token check                                          | `defineMiddleware` with `paths`         |                                            |                            |
| Worker values                                            | `void secret put`                       |                                            |                            |
| Deploy readiness                                         | Unchanged; `CF_ACCESS_*` if ever needed |                                            |                            |
| Status row, remove, restore                              |                                         | `setup.status`, `setup.remove`, `.restore` |                            |
| The staff check                                          |                                         | Scopes, unchanged                          |                            |
| Application, policies, service token, login method, team | Not covered on direct Cloudflare        |                                            | `/accounts/{id}/access/*`  |

The Cloudflare calls go through the Setup CLI's existing helper (`cli/cloudflare-api.ts`), with the Shared
`CLOUDFLARE_API_TOKEN` once it has **Access: Apps and Policies Write**, **Access: Service Tokens Write** and **Access:
Organizations, Identity Providers, and Groups Read** (Write, if the item adds the login method).

## Staging

Its own application `remy-id-staging staff`, token `remy-id-staging-cli`, policies from staging's `ADMIN_EMAILS`, and
application tag on the staging Worker; every name follows from the target's name (`deriveTarget`). Both targets share
the account's one Zero Trust organization and team domain. Proven there first: `bun run setup access -- --target
staging`, the staging smoke, a week of use, then production.

## Cost and limits

- **Zero Trust Free:** up to 50 users. Only staff ever sign in to Access, so a handful of seats; service tokens are not
  users. Cloudflare may ask for a billing profile when Zero Trust is first turned on, even on Free.
- **Access applications:** 2 of the default 500 per account.
- **Worker:** the check runs on covered paths only; one keys fetch per isolate every few hours.
- **Not known yet:** whether the account already has a Zero Trust organization. The read-only connection used for this
  plan has no Access permission (checked 2026-12-24); `bun run setup access` checks it first.

## Decisions for the owner

- **D1. How staff sign in to Access.** Recommend: Cloudflare account sign-in, restricted to account members. Not Remy
  ID (circular). One-time PIN only for a staff member without a Cloudflare account.
- **D2. What Access covers.** Recommend: Admin pages and the staff procedures. Pages alone would leave the staff
  procedures open to anyone holding a stolen staff session.
- **D3. Where the remove runs.** Recommend: from the terminal, like Turnstile; the Worker holds no Access-changing token.
- **D4. MCP.** Recommend: outside Access, protected by its staff-only bearer door. Alternative: behind Access, only for
  MCP clients that can send the service-token headers.
- **D5. `POST /api/clients`.** Recommend: outside for now; other apps' setup scripts call it, and it holds only
  `clients:write`. Revisit when it moves into the contract.
- **D6. workers.dev and preview URLs.** Recommend: leave them on; the middleware refuses staff paths there, since no
  Access token arrives. Alternatives: turn them off (`workers_dev: false`, `preview_urls: false`), or put Access on them
  too (then Void's readiness check needs `CF_ACCESS_CLIENT_ID`/`CF_ACCESS_CLIENT_SECRET`).
- **D7. Access session length.** Recommend: 24 hours for the staff application.
- **D8. Service token lifetime.** Recommend: one year, with `doctor` warning 30 days before it ends; rotating it is the
  item's remove and set up.
- **And:** the row is optional until proven on both targets, then required.

## Left

- [ ] The owner decides D1–D8.
- [ ] The owner, once: turn on Zero Trust Free, and give the Shared `CLOUDFLARE_API_TOKEN` the Access permissions above.
- [ ] File a Void issue asking for an exported Access verifier that accepts service tokens, for apps that keep their
      own sign-in (the owner's call: it is public).
- [ ] Once agreed, build: the list of covered paths and its test, the middleware and its tests (a fake team key set on
      Void's local test environment), the CLI headers, the setup item with its remove, the walk, remove-all and the
      nothing-left check, `doctor`'s checks; then staging, then production.
