# Admin behind Cloudflare Access

Status: **building** — built and tested on fakes (2026-12-24); left: the owner turns on Zero Trust Free and gives the
Shared Cloudflare token the Access permissions, then the live proof on staging (`bun run setup access -- --target
staging`), then production, then the row becomes required.

A second, independent lock on what staff use. Cloudflare checks who is asking at its edge, before the request reaches
the Worker. Remy ID's own staff check (`isStaff`: `ADMIN_EMAILS` plus the staff added in `/admin/users`, and the contract's
scopes) stays exactly as it is.

## The recommendation

- Access covers **Admin pages and the staff procedures** under `/api/rpc`, on each target. Everything apps and ordinary
  people use stays public.
- Staff sign in to Access with **Cloudflare's one-time PIN** sent to their email (the owner's choice, D1): not a
  Cloudflare account, and not Remy ID (it must still open when Remy ID is broken).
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

- **One list of covered paths** (`ADMIN_ACCESS_PREFIXES` in `src/lib/admin-access.ts`), read by the setup item (the
  Access application's destinations), the middleware (`paths`, written as literals because Void reads them without
  running the file; `tests/admin-access.test.ts` compares the two) and a test. The test derives it from the contract:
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

**Decided (the owner, 2026-12-24): one-time PIN.** The Allow policy lists the target's staff (`ADMIN_EMAILS` plus
added staff, read through `users.staff.list`) and requires the
One-time PIN login method; the application allows only that method and goes straight to it. Cloudflare sends the code,
so it opens when Remy ID is down. The factor is the same mailbox as Remy ID's email codes, but the two sign-ins are
separate systems: a Remy ID compromise does not open Access. The earlier recommendation (Cloudflare account sign-in)
stays an option for later: change the policy's login method and the application's `allowed_idps`.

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
  by design: one at Cloudflare, one at Remy ID. When an Access session ends mid-page, a procedure call fails with the
  check's plain-text refusal ("Your Cloudflare Access sign-in has ended or could not be verified. Please open the page
  again to sign in."), which the oRPC client turns into the error message the page shows.
- **Admin CLI and Setup CLI:** each target has its own service token, kept in the vault (`Projects/<worker>`) as
  `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`, the names Void already reads for deploy readiness checks.
  `accessHeaders()` in `cli/_lib.ts` adds the two headers (`CF-Access-Client-Id`, `CF-Access-Client-Secret`) to every
  call to the target's own origins when the vault has them: `adminRpc()`, the Admin CLI's client, the doctor's live
  status. Access turns them into a token carrying `common_name` (the client id) and no email.
- **MCP (D4):** stays outside. MCP clients sign in through Remy ID's OAuth and mostly can't send Access headers or do
  Access's browser sign-in. The bearer door already admits staff only, with scopes ∩ bearer scopes ∩ what `remy-id-mcp`
  is registered for, and destructive scopes are never bearer scopes.
- **Smoke:** sends the service token on the staff calls it makes when it has it (`bun run deploy` and the walk run
  it with the vault). `bun run smoke` alone runs without the vault (`--no-vault`): it then checks that `/admin` and a
  staff procedure are behind Access and skips the checks only staff can make, saying so.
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
- **Fails closed:** no token or a bad one gets 403 in plain text ("Remy ID's staff pages are reached through
  Cloudflare Access. Please open the page again to sign in."); keys that can't be fetched, or a team domain that isn't
  an https origin, get 503; each refusal logs `access.refused` with its code (`src/lib/log.ts`). Off only while the
  Worker lacks `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` (`accessSwitch`): local dev, tests, before the item is set up.
- **Runs only on covered paths**, so the sign-in traffic of 1M users never pays for it.

**Why not Void's ready-made pieces:** `cloudflareAccess()` (`void/auth/cloudflare-access`) makes Access the app's only
sign-in: every other `/api/auth/*` endpoint answers 404, and it wants the whole app behind Access. Remy ID is the
identity provider, so that can't be. `getAccessIdentity()` works only on a Void platform and is `null` on a direct
Cloudflare deploy; `void platform zero-trust` manages only projects on a Void platform. Void's verifier
(`verifyAccessJwt`) is internal and refuses tokens without an email, so service tokens fail it. Until Void exports a
verifier that accepts service tokens (an issue to file), the middleware uses `jose` (installed through Better Auth and
Void, now a direct dependency) with the same rules: `checkAccess` in `src/lib/admin-access.ts`, in
`src/middleware/02.admin-access.ts`.

## The setup item `access`

**Set up**, `bun run setup access` (`-- --target staging` for staging), each step idempotent and by exact name:

1. Reads the Zero Trust organization (team domain); adds One-time PIN as a login method when it is missing. When Zero
   Trust is off, or the token lacks a permission, it stops and names the one dashboard step.
2. Creates (or updates) the service token `<worker>-cli` (one year, D8; renewed when it ends within 30 days, rotated
   when the vault has no secret for it), the policies `<worker> staff` (Allow: the target's `ADMIN_EMAILS`, requiring
   the One-time PIN login method) and `<worker> cli` (Service Auth: that token), and the self-hosted application
   `<worker> staff` with the covered paths as destinations, 24-hour sessions, One-time PIN only.
3. Saves the token's id and secret in the vault (`Projects/<worker>`) when it is new or rotated.
4. Puts `ACCESS_CLI_CLIENT_ID`, `ACCESS_TEAM_DOMAIN`, then `ACCESS_AUD` on the Worker (`void secret put`), last, so
   Access is in front before the Worker starts insisting on it.
5. Proves it: `/admin` without a token is sent to Access; a CLI call without the token is refused; one with it works
   and reads a ready `access` row; the workers.dev host refuses `/admin` (D6).

`cli/admin-access.ts` holds the Cloudflare side (on a fake Zero Trust account in `tests/admin-access.test.ts`);
`cli/setup-access.ts` the command, the vault, the Worker values and the proof.

**Remove**, `bun run setup access -- --remove` (`--keep-vault`, `--keep-provider` as for the other items), the
reverse: the Worker values first, `ACCESS_AUD` first of all (the Worker stops insisting), then the application, both
policies and the token in Cloudflare (by exact name), then the vault copies, then the nothing-left check. The account's
One-time PIN login method stays (shared). Running set up again restores it. Remove-all runs it (refusing production as
always); the single-item remove works on production too, as the last resort above.

**In the contract** (the same on the Web, the CLIs and MCP):

- `SETUP_ITEMS` (`src/lib/setup-checklist.ts`) gains `access`, with `removeVia: "terminal"` and `restoreVia: "terminal"`,
  like Turnstile, Google and Apple.
- `setup.status` gets its row, optional for now. The Worker reports which of its three values it holds and whether
  the team domain is usable. `bun run doctor` adds the vault's copy of the token and what only Cloudflare's API can
  see: the application, policies and token exist and match (destinations, both policies on the application, the staff
  emails against `ADMIN_EMAILS`), and the token's expiry ("Needs attention" 30 days before).
- `setup.remove({ id: "access" })` and `setup.restore` answer `terminal` with the command.
- The walk asks for it after MCP, before the smoke (or `--with access`); remove-all removes it early (newest first),
  and the nothing-left check (`cloudflareLeftovers`) names any Access piece of the target still there.
- A change to the staff (`ADMIN_EMAILS`, or staff added or removed in `/admin/users`) means running `bun run setup
  access` again: the Worker holds no Cloudflare token, so staff answers carry an `accessNote` naming it, and `doctor`
  reports the drift until then. Someone removed but still in Access's list is still refused by Remy ID's own check.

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
- **Not known yet:** whether the account already has a Zero Trust organization, and exactly how Cloudflare's API
  answers when it has none (the item treats 404 or a "not found" error as off, 401/403 as missing permissions). The
  read-only connection used for this plan has no Access permission (checked 2026-12-24); `bun run setup access`
  checks it first.

## Decisions (the owner, 2026-12-24)

- **D1. How staff sign in to Access.** One-time PIN to the staff email. Not Remy ID (circular), not a Cloudflare
  account.
- **D2. What Access covers.** Admin pages and the staff procedures. Pages alone would leave the staff
  procedures open to anyone holding a stolen staff session.
- **D3. Where the remove runs.** From the terminal, like Turnstile; the Worker holds no Access-changing token.
- **D4. MCP.** Outside Access, protected by its staff-only bearer door. Alternative: behind Access, only for
  MCP clients that can send the service-token headers.
- **D5. `POST /api/clients`.** Outside for now; other apps' setup scripts call it, and it holds only
  `clients:write`. Revisit when it moves into the contract.
- **D6. workers.dev and preview URLs.** Left on; the middleware refuses staff paths there, since no
  Access token arrives. Alternatives: turn them off (`workers_dev: false`, `preview_urls: false`), or put Access on them
  too (then Void's readiness check needs `CF_ACCESS_CLIENT_ID`/`CF_ACCESS_CLIENT_SECRET`).
- **D7. Access session length.** 24 hours for the staff application.
- **D8. Service token lifetime.** One year, with `doctor` warning 30 days before it ends; `bun run setup access` renews
  it then, and rotates its secret when the vault has lost it.
- **And:** the row is optional until proven on both targets, then required.

## Left

- [x] The owner decides D1–D8 (2026-12-24).
- [x] Build: the list of covered paths and its test, the middleware and its tests (signed test tokens, the team's keys
      from a loopback server), the CLI headers, the setup item with its remove, the walk, remove-all and the
      nothing-left check, `doctor`'s checks (2026-12-24).
- [ ] The owner, once: turn on Zero Trust Free (Cloudflare dashboard → Zero Trust → a team name → Free), and give the
      Shared `CLOUDFLARE_API_TOKEN` **Access: Apps and Policies Write**, **Access: Service Tokens Write** and **Access:
      Organizations, Identity Providers, and Groups Write** (Read is enough once One-time PIN is a login method).
- [ ] The live proof on staging: `bun run setup access -- --target staging`, then `bun run doctor -- --target
      staging`, `bun run deploy -- --target staging` (its smoke sends the token), a staff sign-in through the one-time
      PIN, and `bun run setup access -- --remove --target staging` and back.
- [ ] Production: `bun run setup access`, after a week on staging; then make the row required.
- [ ] File a Void issue asking for an exported Access verifier that accepts service tokens, for apps that keep their
      own sign-in (the owner's call: it is public).
