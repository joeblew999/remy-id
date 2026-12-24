# Remy ID as a product other people can use

Status: **building** — reviewed 2026-12-24 (install and operate, app developers, people and staff); the open
client endpoints are closed and deployed; stage 4 built (the first release tag is the owner's); stages 1–3 in
progress; waits on the owner for the three decisions below.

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

- [ ] The app's name from its registered `client_name` on `/sign-in` (as `/consent` does), not the hard-coded
      `KNOWN_APPS` lists in `src/pages/sign-in.tsx` and `src/pages/consent.tsx`.
- [ ] `_not-found` and `_error` pages in the layout, translated, with a way back; the staff-only 403 as a page, not
      plain text naming `ADMIN_EMAILS`.
- [ ] A title per page (`titleTemplate` and a translated `head()` title), not "remy-id" on every tab.
- [ ] Readable sign-in errors: known codes mapped to sentences, a reference for the rest.

### 2. Settings, not our constants

- [ ] One instance config (domain, zone, service slug, environments, `protected`, privacy URL, sender name) read by
      `src/lib/deploy-targets.ts` and `void.config.ts`; ours becomes one instance's file. The workers.dev
      subdomain read from Cloudflare (`GET /accounts/{a}/workers/subdomain`), not `gedw99`.
- [ ] The Worker knows its own host from a deploy-time value; `deployTargetForUrl` never falls back to our
      production (on a stranger's domain the MCP resource identifier says ours today).
- [ ] Tests derive their expectations from a fixture instance, not ~50 lines pinning our hostnames.
- [ ] Instance state out of `src/`: the D1/KV ids and `void.lock.json` per instance, so upstream updates never
      conflict for a fork.
- [ ] `protected: true` replaces the "production" name checks in `cli/environment.ts` and
      `cli/environment-plan.ts`: any unprotected instance can be created and removed.
- [ ] One `AUDIT_RETENTION_DAYS` (today 30 in `src/lib/retention.ts`, 90 in `src/lib/admin-catalog.ts`).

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

- [x] One `remy-id` command (`cli/remy-id.ts`, table in `cli/remy-id-commands.ts`): setup, doctor, admin, deploy,
      smoke, logs, each with `--help` and `--version`, through the same target runner as the scripts; a bare run
      prints help. A bare `setup` prints help too, and the walk starts only on a target named with `--target` (or
      one a person types in a terminal); with no terminal it is refused before anything runs. Scripts run their own
      scripts with `scriptCommand()` (the binary runs itself, never `bun`), messages say `remy-id …` in the binary,
      fnox.toml is embedded. Still needing a checkout until stage 5, and saying so: `deploy`, and the setup steps
      that run `void secret`, `void email` and `void db execute` (so the walk and the doctor).
- [x] `bun build --compile` per OS and arch (`bun run build:cli`: macOS arm64/x64, Linux x64/arm64, Windows x64;
      ~134 MB each, the runtime inside) into `build/cli/` with `SHA256SUMS`, the version, commit and binary flag
      stamped in. Proven standalone on macOS arm64 (no Bun on PATH, outside the checkout); the others build in CI.
- [x] A version in `package.json` (0.1.0), `CHANGELOG.md` with upgrade notes, the version and commit in `/health`,
      the MCP server and the admin footer (Vite `define` for the Worker, `src/lib/version.ts`).
- [x] GitHub Actions: the gate on every push and pull request (`.github/workflows/ci.yml`, plus the binary run
      without Bun); on a `vX.Y.Z` tag the binaries, `SHA256SUMS` and the changelog entry on a GitHub Release
      (`release.yml`; it checks the tag is `package.json`'s version, and attests the binaries once the repo is
      public); asset names `remy-id-<os>-<cpu>` as `mise use github:joeblew999/remy-id` matches them. Waits on
      the owner for the first tag (rename `[Unreleased]` to `[0.1.0]` first).
- [x] Unattended runs: `--with` / `--without` for every optional step of the walk (passed through by
      `setup:selftest -- --from-nothing`, with `--admin` and `--delete-empty-worker`), every question names the
      flag that answers it (`--yes`, `--email`, `--otp`, `--from-json`, …), and with no terminal a question stops
      the run at once. The Google and Apple console steps need a person (Google also takes `--from-json`).
- [ ] Prompts and openers that work on Windows and Linux (`readLine` still uses `sh` and `stty`): stage 3.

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

- [ ] README rewritten for strangers (what it is, try it, self-host, add an app, licence); our operations notes move
      to `docs/operations.md`.
- [ ] `/docs` pages through `@void/md` (already wired): quick start, add an app with any OIDC library (the issuer
      is `…/api/auth`, exactly; discovery, scopes, claims, lifetimes, PKCE, logout, `idp_hint` / `login_hint`,
      errors, EdDSA), notices (all five events), staff guide, MCP, security model, FAQ.
- [ ] `public/llms.txt` and a `skills/remy-id` agent skill (add sign-in to an app).
- [ ] `/docs/try`: a public PKCE client that runs the whole sign-in against the live site and shows the tokens.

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
