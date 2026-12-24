# Remy ID as a product other people can use

Status: **building** — reviewed 2026-12-24 (install and operate, app developers, people and staff); the open
client endpoints are closed and deployed; stages 1 (public screens) and 2 (settings, not constants) are in; stage 6's
docs, README, llms.txt and skill are written (left: `/docs/try`, translation, raw markdown); stage 4 in progress;
waits on the owner for the three decisions below.

Today Remy ID is a well-built service that only we can run: from our checkout, with our vault, our domain, our Mac and
Bun. A product works for someone who has never met us: they find it, install it, set it up, use it, update it and
remove it, each in one step, with docs written for them. Sigillo is the bar we hold it to (`npx sigillo self-host`,
releases with a bundle and per-OS binaries, a CLI anyone installs, docs for strangers). The same rules apply to every
tool and service we build, the secrets app included.

## What "done" means for anything we ship

- **Installs without our checkout:** a standalone `remy-id` binary per OS (no Bun, no Node), from a GitHub release,
  with checksums; `mise use github:joeblew999/remy-id` or a one-line installer; the same command updates.
- **Versioned:** semver, a changelog with upgrade notes, the version in `--version`, `/health` and the MCP server.
- **Settings, not our constants:** domain, Cloudflare account, names and environments come from the operator's
  settings; nothing in code says `ubuntusoftware.net`, `gedw99` or our vault.
- **Any machine:** secrets from plain environment variables by default (fnox and Sigillo optional); no macOS
  keychain, `security`, `pbcopy`, `open -a "Google Chrome"` or `stty` on the default path.
- **Up, update and down in one command each,** for any instance, the operator's own production included (a
  `protected` flag instead of "production" by name), with a backup before anything is deleted.
- **Docs a stranger can follow,** an `llms.txt` and an agent skill.
- **Safe unattended:** `--help` everywhere, never a bare run that starts work on production, every question
  answerable by a flag, and an unattended run fails fast on a question it can't answer.

## The owner's decisions

1. **Public repo and licences.** The server says AGPL-3.0-or-later in `package.json` with no LICENSE file;
   `clients/` is MIT. Nobody can install, fork or legally host it while the repo is private. Recommended: server
   AGPL, clients MIT, LICENSE files, then the repo public (or `clients/` in its own public repo first).
2. **Product shape.** Recommended: Sigillo's shape. Strangers self-host their own copy on their own Cloudflare; our
   production stays the hosted copy for Remy apps. Opening our production to outside apps (a developer console,
   per-tenant brands, pairwise `sub`) is a separate, later plan.
3. **Their own name.** Recommended: yes, through operator settings (name, logo, colours, support address, privacy
   and terms links). It costs one re-translation of 24 messages.

## Stages

Sizes: small (hours), medium (a day or two), large (more). Sources: the three reviews and the packaging spike
(2026-12-24).

### 0. Security (done)

- [x] Better Auth's client and consent endpoints were open to any signed-in session (`POST /oauth2/create-client`
      answered 201 for a person with an account). Closed in `disabledPaths` plus `clientPrivileges: () => false`,
      tested (`tests/oauth-client-endpoints.test.ts`), smoke-checked, deployed to staging and production. Production
      and staging held only Remy ID's own clients.

### 1. Public screens a stranger's people see (no decision needed)

- [x] The app's name from its registered `client_name` on `/sign-in` (as `/consent` does), not the hard-coded
      `KNOWN_APPS` lists in `src/pages/sign-in.tsx` and `src/pages/consent.tsx`.
- [x] `_not-found` and `_error` pages in the layout, translated, with a way back; the staff-only 403 as a page, not
      plain text naming `ADMIN_EMAILS`.
- [x] A title per page (`titleTemplate` and a translated `head()` title), not "remy-id" on every tab.
- [x] Readable sign-in errors: known codes mapped to sentences, a reference for the rest.

### 2. Settings, not our constants

- [x] One instance config, `remy-id.instance.json` (checked by `src/lib/instance.ts`: service slug, domain, zone,
      environments with `protected`, optional workers.dev subdomain, secrets origin, privacy URL, sender name),
      read by `src/lib/deploy-targets.ts` and `void.config.ts`; ours is one instance's file, and every derived name
      came out byte for byte the same (`tests/instance.test.ts`). Without a workers.dev subdomain the instance has
      only its custom domain, and the CLI asks Cloudflare (`GET /accounts/{a}/workers/subdomain`) where it needs one
      (`register:client --redirect-path`; the deploy warns when the instance's differs from the account's).
- [x] The Worker knows its own target: `void.config.ts` sets the Worker var `REMY_ID_TARGET`; `requestSite`
      (`src/lib/worker-site.ts`) answers by the request's host among the instance's addresses, else as that target,
      never ours (the MCP resource identifier, `/.well-known/oauth-protected-resource`, setup status, app checks).
- [x] Tests derive their expectations from the instance or the fixture instances in `tests/_instance.ts` (another
      domain in a parent zone; one whose default environment is "live" and whose "production" is unprotected); only
      `tests/instance.test.ts` pins ours, and it fails if our domain or workers.dev subdomain appears in code.
- [x] Instance state out of `src/`: the D1/KV ids in `instance-state/<service>.<domain>.json`, keyed per instance
      so a fork's pulls never conflict. `void.lock.json` stays at the root: Void 1.20 reads it from there only, and
      it carries the email binding and sender `void email setup` wrote, so a fork commits its own.
- [x] `protected` replaces the "production" name checks in `cli/environment.ts`, `cli/environment-plan.ts`,
      remove-all and the selftest: a protected environment is never removed and its storage never created over
      data it had (only from nothing); an unprotected one is created and removed after typing its address. A test
      fails on code that picks a target by the name "production" or "staging".
- [x] One `AUDIT_RETENTION_DAYS` (30, the owner's 2026-12-24 decision) for the nightly job, the Web prune and the
      contract's default.
- [ ] The Worker's rate-limit namespace ids per instance: today every instance counts in 1001–1007 (+1000 per
      environment), which collide when two instances share a Cloudflare account.

### 3. Secrets without our vault

- [ ] A `SecretStore` behind `vaultSet` / `vaultRemove` / the runner: environment variables (and a `0600` file) by
      default, fnox and Sigillo as options. Cloudflare credentials from `CLOUDFLARE_API_TOKEN` or the Void/cf
      login. The Worker's secrets are the source of truth; `BETTER_AUTH_SECRET` is handed to the person once.
- [ ] Cross-platform prompts and openers (no `stty`, `pbcopy`, `open -a`, `~/.Trash` on the default path).
- [ ] `register:client` prints or writes the app's credentials (JSON) instead of writing sibling repos' vault
      folders.
- [ ] A preflight before the walk: the token's permissions (`GET /user/tokens/verify` and a probe per API), the
      zone, Email Sending, the plan; a pre-filled token-creation link.

### 4. The `remy-id` binary and releases

- [ ] One `remy-id` command: setup, doctor, admin, deploy, smoke, logs as subcommands, `--help` and `--version`
      on each; a bare run prints help (today a compiled Setup CLI run bare starts the walk on production).
- [ ] `bun build --compile` per OS and arch (macOS arm64/x64, Linux x64/arm64, Windows x64; ~140 MB each, the
      runtime inside), the version stamped in.
- [ ] A version in `package.json`, `CHANGELOG.md` with upgrade notes, the version and commit in `/health`, the MCP
      server and the admin footer.
- [ ] GitHub Actions: the gate on every push; on a `vX.Y.Z` tag the binaries, `SHA256SUMS` and the changelog entry
      on a GitHub Release; installable with `mise use github:joeblew999/remy-id`.
- [ ] Unattended runs: `--with` / `--without` for every optional step (today `setup:selftest -- --from-nothing`
      stops at "Set up Sign in with Google now?"), and a question in a non-interactive run fails at once.

### 5. Self-host from a release

- [ ] A target-neutral Worker bundle on each release (modules, assets, migrations, a manifest of bindings, crons,
      queues, rate limits). Ask Void first for "deploy a prebuilt Worker artifact" (`--skip-build` is unavailable
      for Worker apps); else the six `bunx void` calls move onto `cli/cloudflare-api.ts` (script upload with
      assets, D1 migrations, queues, crons, domain, secrets, email onboarding).
- [ ] `remy-id self-host --domain …` from nothing, the same command updates (only new migrations, never a new
      `BETTER_AUTH_SECRET`), `remy-id remove` backs up first.
- [ ] The installed version recorded in D1; a release with a contract step names the lowest release it may
      upgrade from, and the installer refuses to skip past it.
- [ ] `remy-id backup` (D1 export to a file) and a documented restore (Time Travel or an export).

### 6. Docs for strangers

- [x] README rewritten for strangers (what it is, try it, self-host, add an app, licence); our operations notes move
      to `docs/operations.md`.
- [x] `/docs` pages through `@void/md` (already wired): quick start, add an app with any OIDC library (the issuer
      is `…/api/auth`, exactly; discovery, scopes, claims, lifetimes, PKCE, logout, `idp_hint` / `login_hint`,
      errors, EdDSA), notices (all five events), staff guide, MCP, security model, FAQ. Every fact checked against
      the code and a local sign-in with openid-client, jose, go-oidc and Authlib; `tests/docs.test.ts` renders each
      page and fails when discovery, the notice events or a lifetime drift from what the pages say.
- [x] `public/llms.txt` and a `skills/remy-id` agent skill (add sign-in to an app).
- [ ] `/docs/try`: a public PKCE client that runs the whole sign-in against the live site and shows the tokens.
- [ ] The docs in Paraglide (27 languages): today `/docs` is English, with English page chrome (the locale middleware
      skips it).
- [ ] The docs' markdown served as text (`/docs/<page>.md`) and an `llms-full.txt`: Void serves no raw markdown, and
      a route of our own would sit outside the contract (`tests/unity.test.ts`); look for a build-time way.
- [ ] The README's "Try it" and `docs/operations.md` updated when the `remy-id` binary (stage 4) and self-host from a
      release (stage 5) land, and `run-your-own.md` when environment-variable secrets (stage 3) do.

### 7. App developers

- [ ] Per-app registration credentials in place of the `BETTER_AUTH_SECRET` HMAC on `POST /api/clients`.
- [ ] The client library released (`clients-vX.Y.Z`, the owner's), then on crates.io and npm; the token verifier as
      its own TS package; Tauri 2 support or a clear "Tauri 3 alpha" note pointing at the core crate.
- [ ] Examples run against staging in CI: Hono with openid-client, Next.js with Auth.js, Go, Python, a browser app,
      AppAuth for iOS and Android.
- [ ] Discovery says only what registration can do (`private_key_jwt`, back-channel logout); look into RS256/ES256
      next to EdDSA for .NET and Spring.

### 8. Operators and the people signing in

- [ ] Operator settings (name, logo, colours, support address, privacy and terms links, sender name) in
      `runtime_setting`, through `public.config` and an audited admin procedure; "contact an administrator" names
      the support address; privacy and terms on `/sign-in`, `/consent`, the footer and discovery.
- [ ] Staff managed from `/admin/users` (`ADMIN_EMAILS` as the bootstrap list), per-person CLI sign-in through
      Remy ID's own OpenID Connect instead of signing with the master secret, an MCP connect command without fnox.
- [ ] Security emails to the person (address changed, method connected or removed, account deleted), data export,
      email change by code, their own sign-in history, then passkeys.
- [ ] An alert webhook as a second channel, `/health?deep=1`, and the Cloudflare plan and costs written down.

### 9. Trust files (after decision 1)

- [ ] LICENSE, SECURITY.md, `/.well-known/security.txt`, CONTRIBUTING.md, issue templates.

### Parked

- A multi-tenant hosted service (tenants, per-tenant issuer, brand and staff): only if the owner wants Remy ID as a
  service others sign up to (decision 2).
