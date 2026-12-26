# Changelog

Every release of Remy ID: the server (the Worker), the `remy-id` binary, and `@joeblew999/remy-id-client`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Each release has an **Upgrade notes**
section: what an operator must do, in order, when moving to it from the release before. A release
tag is `vX.Y.Z`; the release workflow checks that it matches the `version` in `package.json`.

## [Unreleased]

## [0.1.3] - 2026-12-26

### Added

- **Real monorepo layout:** `server/` (Void Identity Provider, `sourceDir: "server"`), `cli/` (5-command `remy-id` CLI), `sdk/` (`@joeblew999/remy-id-client`), `apps/mobile/` (Capacitor 9 iOS & Android app wired to `/api/me`), and `apps/protected-api/` (real Cloudflare Worker API verifying Remy ID Ed25519 JWTs locally with CORS).
- **Zero-instance standalone binary support:** `remy-id status --url https://...`, `remy-id status --help`, and `remy-id admin <subcommand> --help` run anywhere with zero `remy-id.instance.json`, zero Bun, and zero Node.
- **Live try-it links in `README.md`:** direct links to live Production and Staging sign-in, docs, `/health`, and OIDC discovery right at the top.

### Upgrade notes

No database migrations. Deploy staging (`bun run deploy -- --target staging`) then production (`bun run deploy`), and verify with `remy-id status --url https://remy-id.ubuntusoftware.net`.

## [0.1.2] - 2026-12-26

### Changed

- **Unified 5-command CLI & dev surface:** collapsed 13 overlapping commands and 51 `package.json` scripts into 5 identical commands across checkout (`bun run …`) and standalone binary (`remy-id …`) — `setup`, `status`, `admin`, `deploy`, and `logs` — all accepting `--target <env>` consistently.
- **Unified `status` command (`cli/status.ts`):** replaces `smoke`, `verify-security`, and `doctor` with one secret-free 23-check live health + OIDC/JWKS + default-deny + security headers + Turnstile verifier.
- **Eliminated workspace race conditions & ordering bugs:** added atomic `.remy-id/.void-workspace.lock`, automatic `void.lock.json` snapshot/restore on non-default target runs, automatic Paraglide i18n compilation in `vite.config.ts`, and sequential response consumption in `tests/admin-access.test.ts`.
- **Docs drift guard (`tests/docs-sync.test.ts`):** deleted 2,272 lines of stale `plans/` and `docs/` duplicates, rewrote `README.md` with copy-paste quick starts, and fail `bun run check` (~1.5s) if any doc references a missing script or command.
- **Removed ~5,460 lines of dead CLI & bundle-engine code:** deleted `self-host`, legacy selftest/proof scripts, and the hand-rolled Worker bundle uploader.

### Upgrade notes

No database migrations. Deploy staging (`bun run deploy -- --target staging`) then production (`bun run deploy`), and verify with `bun run status`.

## [0.1.1] - 2026-12-26

### Security

- **Locked down `setup.status`:** changed from anonymous to `requires("setup:read")`, closing a 14 KB unauthenticated infrastructure/readiness leak.
- **Enforced Content-Security-Policy:** switched `csp.reportOnly` from `true` to `false` in `void.config.ts` so nonce-based CSP and `frame-ancestors 'none'` are enforced on every page.
- **Added `SECURITY.md` and `bun run verify:security`:** 19-check live security audit proving OIDC/JWKS, default-deny on MCP/oRPC/Admin/Clients, enforced CSP, HTTP security headers, and Turnstile against any deployment.

### Changed

- **Contract-driven admin CLI (`cli/contract-cli.ts`):** deleted 1,030 lines of hand-written `cli/admin-commands.ts`; every oRPC procedure in `src/contract/` now auto-generates CLI commands, Zod-validated flags, `--yes` destructive confirmation, `--all` pagination, and `--help` directly from the contract.
- **Unified folder layout:** organized `cli/` into 13 top-level entrypoints + `cli/{cloudflare,setup,lib}/` and `src/lib/` into `src/lib/{auth,account,admin,setup,shared}/`.
- **Faster, quieter SDLC:** added `bun run check:fast` (~1–3s inner loop), switched `bun run test` to `--silent=passed-only --reporter=dot`, silenced warning spam for unconfigured optional secrets, and switched `fnox.toml` from NodeWarden to the `remy-secrets` Lua plugin (`https://remy-secrets.ubuntusoftware.net`).

### Upgrade notes

No database migrations. Re-deploy with `bun run deploy -- --target staging` then `bun run deploy`, and verify with `bun run verify:security`.

## [0.1.0] - 2026-12-25

The first versioned release, 0.1.0. Everything below is what exists today.

### Added

- **`@joeblew999/remy-id-client`**: unified TypeScript client package (`./capacitor` for Capacitor 9 iOS/Android sign-in, `./verify` for local JWT access-token verification in APIs), published to GitHub Packages and attached as a `.tgz` on each GitHub release.
- **The `remy-id` command**, one standalone binary per OS (macOS arm64 and x64, Linux x64 and arm64,
  Windows x64) with no Bun, Node or checkout needed: `self-host`, `setup`, `doctor`, `admin`,
  `smoke`, `logs`, `deploy`, `backup` and `remove`, each with `--help` and `--version`. Built by
  `bun run build:cli`; each GitHub release carries the binaries and `SHA256SUMS`. Every command picks its target with `--target <name>`
  through the same target runner as the `bun run` scripts.
- **Self-host from a release**: `remy-id self-host --target <name>` installs Remy ID on your own
  Cloudflare account from the release's prebuilt Worker bundle (`remy-id-worker.json.gz`, checked
  against its sha256; `--bundle <file>` for one you have), with no checkout, Bun or Void: the walk
  through Cloudflare's API (D1, KV, queues, migrations, the Worker and its domain, Email Sending,
  the secrets, Turnstile, the optional providers, smoke). The same command updates: only the new
  migrations run, the secrets and data stay. The Worker reads your instance from its
  `REMY_ID_INSTANCE_JSON` var, so one bundle serves every operator. Built by `bun run build:bundle`
  and attached to each release.
- **Safe updates**: the release a database runs is recorded in D1 (`runtime_setting`,
  `installed_release`). A migration that drops what an older release reads names the oldest release
  it may upgrade from (`-- remy-id:upgrade-from <version>`); self-host refuses to skip past it and
  names the release to install first, and never goes back to an older release.
- **Backups**: `remy-id backup --target <name>` exports the D1 database to a timestamped `.sql` file
  (readable by you only) in `.remy-id/backups/`, and removing an unprotected environment backs it up
  first (`--no-backup` to skip). Restoring (D1 Time Travel, or a backup file) is in
  `/docs/run-your-own`.
- **Secrets without our vault**: a secrets store per instance (`"secrets": {"store": …}` in
  `remy-id.instance.json`, or `REMY_ID_VAULT` for one run). `env`, the default, reads environment
  variables and keeps what the setup makes in `.remy-id/<environment>.env` beside the instance
  file, readable by you only; a removed value waits in `.remy-id/<environment>.removed.env` until
  `remy-id setup restore-secrets` puts it back. `fnox` (NodeWarden, or Sigillo when this Mac's
  keychain holds its tokens) and `sigillo` are the others. With the env store the Cloudflare account
  is looked up from `CLOUDFLARE_API_TOKEN` when `CLOUDFLARE_ACCOUNT_ID` isn't set (`--account <id>`
  picks one of several), and a new `BETTER_AUTH_SECRET` is named as the one value to keep
  (`--show-secret` shows it once, in a terminal).
- **The binary runs as your instance**: `remy-id` reads the `remy-id.instance.json` in the current
  folder or one above it (or `--instance <path>`, `REMY_ID_INSTANCE`), and `remy-id init` writes a
  starter one. Prompts, the browser opener and the clipboard work on macOS, Linux and Windows.
- **Versions everywhere**: `/health` and the MCP server report the version and the git commit the
  Worker was built from; `remy-id --version` reports the binary's.
- **Unattended runs**: the walk's optional steps take `--with google,apple,access` or `--without …`
  (also through `setup:selftest -- --from-nothing`); with no terminal, any question no flag answered
  stops the run at once and names the flag that answers it.
- **OpenID Connect and OAuth 2.1 identity provider** on Cloudflare Workers with Void and Better
  Auth: sign-in by email code, Google and Apple; consent; EdDSA-signed tokens with key rotation;
  native (public PKCE) apps; the token exchange for native Sign in with Apple; RFC 8417 security
  notices to apps, with retries.
- **People's screens** (`/sign-in`, `/consent`, `/account`) in 27 languages, with the app's
  registered name on sign-in, a title per page, translated not-found and error pages, and sign-in
  errors as sentences.
- **Settings, not our constants:** one `remy-id.instance.json` (service, domain, zone, environments
  with a `protected` flag, and optional workers.dev subdomain, secrets origin, privacy address and
  sender name) names every target. The first environment listed is the default; a protected one is
  never removed by a script. The D1 and KV ids the Setup CLI records live in
  `instance-state/<service>.<domain>.json`.
- **Docs for strangers:** `/docs` (quick start, adding an app, notices, staff guide, MCP, security
  model, FAQ), `llms.txt` and a `remy-id` agent skill.
- **Staff tools**: `/admin/*` (setup, apps, OAuth clients, users, audit, keys), the Admin CLI and
  MCP, all on one oRPC contract with one access rule per procedure and an audit row for every
  write; Cloudflare Access in front of Admin, off until a target is set up.
- **Setup that round-trips**: the Setup CLI takes a target from nothing to fully set up and back
  (`setup -- --remove-all`), with staging as a second target and Sigillo or NodeWarden as the vault.
- **Operations**: `doctor`, `smoke`, `logs`, Analytics Engine metrics and a health job that emails
  staff.
- **Preflight**: `remy-id preflight --target <name>` (`bun run preflight`) checks, changing nothing, that the
  Cloudflare token reaches every API the setup uses, that the zone is on the account and active, and that Email
  Sending is available; it names each missing permission with a link to Cloudflare's token form filled in with what
  the setup needs. `--json`; exits 0 when ready, 1 when not. The walk and `self-host` run it first
  (`--skip-preflight` skips it).
- **Your `wrangler login` as the Cloudflare credential**: without `CLOUDFLARE_API_TOKEN`, the env store uses the
  login `wrangler login` (or `cf auth login`) left on this computer, renewing it when it has expired.
- **Rate limits per installation**: each installation counts its sign-in rate limits in its own block of
  Cloudflare rate-limit ids, picked from its service and domain (`rateLimitOffset` in the instance file sets
  it), so two installations on one Cloudflare account never share their limits.
- **`bun run self-host:selftest`**: a stranger's whole lifecycle with the compiled `remy-id` binary from an
  empty folder (init, self-host, update, a later release, a refused skip past a floor, backup, remove, nothing
  left), against a fake Cloudflare in CI, and as a throwaway installation on a real account with `--real`.
- **Try sign-in** at `/docs/try`: the whole sign-in against the Remy ID you are reading, from the browser, with the
  ID token decoded and verified, userinfo, revoke and sign-out. Its public client is a new setup item, `docs-try`
  (`bun run setup docs-try`, the admin setup page, or the MCP setup tools), removed the same way and by remove-all.
- **The docs as text**: each page's markdown at its address plus `.md`, and every page in `/llms-full.txt`, built
  with the site. `llms.txt` links to them.
- **First party on apps**: `bun run setup app add|update -- --first-party` (or `--not-first-party`), and the
  matching checkbox and switch on `/admin/apps`. It marks all of the app's clients, which then get the `staff`
  claim.
- **Examples**: Next.js with Auth.js, and a browser app with a backend for frontend. CI runs every example against
  a local Remy ID with Go and Python; `REMY_ID_EXAMPLES_REQUIRE_ALL=1` makes a missing tool fail
  `bun run examples:check` instead of being skipped.
- **Docs**: which .NET and Spring versions can't verify EdDSA ID tokens, and the workarounds.
- **Change email address by code**: `/account` sends a 6-digit code to the new address and changes it when the code
  comes back (within 24 hours of signing in; never a staff address; an address that belongs to another account gets
  no code and the same answer). Both addresses are told, and apps get `identifier-changed`.
- **Passkeys**: add, rename and remove them on `/account`, and sign in with one on `/sign-in` (also during an app's
  sign-in). Bound to the address the request reached; up to 20 per person; the last way in can't be removed; the
  person is emailed when one is added or removed; included in "Download my data".
- **Alert webhook**: health alerts can also go to a webhook, signed (`X-Remy-ID-Signature: t=<unix>,v1=<hex
  HMAC-SHA256 of "<t>.<body>">`), retried for about 80 minutes; `bun run setup alerts -- --webhook <url>` (also an
  optional step of the walk: `--with alerts --webhook <url>`).
- **`/health?deep=1`**: checks the database, KV, email, queues, signing keys and installed release, each with a
  status and time; answers 503 when one fails; limited to 10 a minute per IP. `bun run smoke` checks it.
- **Staff managed in Admin**: staff add and remove other staff by email under Users → Staff, with
  `remy-id admin staff list|add|remove`, or through the contract (`users.staff.*`; MCP may read the list, never change
  it). `ADMIN_EMAILS` stays the bootstrap list: always staff, never removable from a screen. Each change is audited;
  someone removed loses staff on their next request.
- **Command-line sign-in as yourself**: `remy-id admin login` signs a person in through Remy ID's own OpenID Connect
  in the browser (loopback and PKCE; `--no-browser` prints the address), with the target's command-line client
  `<worker>-cli`, a new setup item `cli` (`bun run setup cli`, its remove, the walk, remove-all). The CLIs then act as
  that person with their own staff permissions, named in the audit log; `whoami`, `logout`. Tokens are kept in
  `.remy-id/<target>.sign-in.json` (0600) and refreshed. Signing with `BETTER_AUTH_SECRET` stays for automation.
- **MCP connect without a secret**: `remy-id mcp connect` (`bun run mcp:connect`) prints Claude Code's
  `claude mcp add …` and what any other MCP client needs, or runs it with `--apply`.

### Changed

- The CLIs and pages send a request again (twice, after 1 s and 3 s) when no procedure answered it: an HTML 5xx
  from Cloudflare's edge in a new Worker's first minutes, or from a Worker refusing before the contract runs. A
  procedure's own failure is never sent again.
- `bun run setup:selftest -- --from-nothing` works out every answer the walk needs before it removes anything (the
  environment's staff list, the email onboarding, and with no terminal each optional step), so it runs unattended;
  in a checkout `--onboard-email` onboards through Cloudflare's API, as self-host does.
- The MCP connector `remy-id-mcp` is a public client (PKCE, no secret).
- Cloudflare Access's staff policy is made from Remy ID's staff (`ADMIN_EMAILS` plus added staff); `bun run doctor`
  reports the difference.
- Staff-only clients send a non-staff person back to a native app's loopback redirect on any port with
  `access_denied`, as sign-in matches it.
- `bun run admin login` no longer uses an email code and a cookie file.
- Email change refuses any staff address, added staff included.
- `/health?deep=1` checks Email Sending's binding only: the sender is the build's, which Void keeps from app code.
- A bare `setup` prints its help. The walk starts only on a target named with `--target` (the
  default environment too: `bun run setup -- --target <name>`), or after a person types the
  target's name in a terminal.
- The MCP server reports Remy ID's version instead of `1.0.0`.
- `register:client` prints the app's credentials once in a terminal, or writes them as JSON
  (`--json` to stdout, `--out <file>` readable by you only). Writing another app's vault folder
  (`--target-folder`) or its Worker secrets (`--target-dir`) happens only when asked.
- **Turnstile's keys are read back from Cloudflare** (the widget named after the service) instead of being kept in
  the secrets store; `setup secrets` no longer pushes them.
- **Remove without a live Worker**: the removes that go through the Worker (apps, email codes, the MCP client)
  first ask its `/health`; when it doesn't answer, what they would delete goes with the database.
- **A checkout's deploy records its release** in the database, as `remy-id self-host` does.

### Upgrade notes

- `remy-id self-host` on a database a checkout deployed (which records no release) needs
  `--from <version>` only when the release contains a contract step; otherwise it updates as usual
  and records its release. Checkout deploys (`bun run deploy`) are unchanged and record none.
- Run the walk as `bun run setup -- --target <name>` (or `remy-id setup --target <name>`): a bare
  `bun run setup` now prints help instead of starting the walk on the default environment.
- Scripts that ran the walk or the selftest unattended must answer the optional steps up front with
  `--with` or `--without`; without them the run stops at the first question instead of skipping it.
- A checkout that recorded D1 and KV ids in `src/lib/cloudflare-ids.ts` now keeps them in
  `instance-state/<service>.<domain>.json`; the next deploy looks them up by name and writes the
  file. Commit it.
- Removing an unprotected environment asks for its address (not its name) unless `--yes`.
- An instance file without a `secrets` line now uses the env store. To keep reading fnox, add
  `"secrets": { "store": "fnox" }` (Remy ID's own instance file has it).
- `register:client` with neither `--target-folder`, `--target-dir`, `--json` nor `--out` now prints
  the credentials (in a terminal; with no terminal it stops before registering). Setup scripts of
  other apps that relied on it writing their vault folder must pass `--target-folder` and
  `--target-dir`.
- Nothing changes in the database or the Worker's secrets.
- Turnstile keys a store already holds keep working and are no longer needed; nothing writes them now, and a remove
  still takes them away. In `fnox.toml`, `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are now
  `if_missing = "ignore"`. The setup token needs Account → Turnstile → Edit to read the widget's secret (run
  `remy-id preflight` to check).
- The walk now stops before changing anything when the token lacks a permission; pass `--skip-preflight` to start
  it anyway.
- An installation that already counts in rate-limit ids 1001–1007 and wants to keep them sets
  `"rateLimitOffset": 0` in its instance file; otherwise its counts start fresh in its own block after the next
  deploy (a minute's limits reset, nothing else).
- After deploying, run `bun run setup docs-try -- --target <name>` (or choose Set up on the "Try-it page in the
  docs" row of `/admin/setup`) on each environment; the walk does it for a new one. Until then `/docs/try` says it
  isn't set up. `bun run doctor` shows the row.
- New migration `20261225015534_lively_thunderbolt_ross` (the `passkey` table); the next deploy, or
  `remy-id self-host`, runs it. New dependency `@better-auth/passkey` 1.7.31 (`bun install`).
- Passkeys work only on the address they were made on: moving an instance to another domain leaves people to sign
  in with a code there.
- New audit events: `account.email_change_started`, `account.passkey_added`, `account.passkey_renamed`,
  `account.passkey_removed`, `health.alert_webhook_failed`; passkey sign-ins are `auth.sign_in` /
  `auth.sign_in_failed` with target `passkey`.
- New optional Worker secrets `ALERT_WEBHOOK_URL`, `ALERT_WEBHOOK_SECRET` (set by `bun run setup alerts`; without
  them alerts go by email only, as before).
- New rate limiter `HEALTH_DEEP_LIMITER` (the eighth id of the installation's block); the next deploy adds it.
- The deploy runs migration `20261225021947_misty_hemingway` (adds the `staff_member` table).
- On each target, run `bun run setup mcp -- --target <name>`: it registers `remy-id-mcp` again as a public client and
  removes `MCP_CLIENT_ID` and `MCP_CLIENT_SECRET` from the secrets store (kept for `secrets:restore`). Connected MCP
  clients sign in again; reconnect Claude Code with `bun run mcp:connect -- --apply --replace`.
- On each target, run `bun run setup cli -- --target <name>`, then `bun run admin login`. Delete
  `~/.config/remy-id/cli-sessions.json`; `REMY_ID_SESSION_COOKIE` and `REMY_ID_SESSION_FILE` are gone.
- With Cloudflare Access on, run `bun run setup access` after staff change, so Access lets them in.
