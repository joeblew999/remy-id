# Remy ID as a product other people can use

Status: **building** — waves 1 and 2 under _Next, in order_ are done, proven and live (2026-12-25); what's left:
wave 3 (the costs at 1M users, a flaky test, retiring the legacy HMAC; the docs stay in English, no AppAuth examples), wave 2's live proofs that need a
person, and decisions 1–4 and the first tags, which wait on the owner.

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
4. **Consent for outside apps.** Recommended: an app that isn't first party always shows the consent screen.

## Next, in order (2026-12-25)

Everything below follows AGENTS.md: each step an operator takes is a `package.json` script and, where an operator
needs it without a checkout, a `remy-id` command; **each proof is a script too**, never commands typed once and
lost; each setup item round-trips; staging first, then production.

**Wave 1, the lead, in this order (it reaches Cloudflare): done 2026-12-25.**

1. The rate-limit namespaces per instance (stage 2's open box), so a second instance on one Cloudflare account
   never shares production's sign-in limits.
2. Remove without a reachable Worker (stage 5's open box), and the remove warning that still describes Void's
   deploy in the binary.
3. A checkout's `bun run deploy` records the installed release too, so self-host never needs `--from` on it.
4. Drop `audit_log_actorEmail_idx` (stage 8's open box; the new index has been live since 2026-12-24).
5. `bun run self-host:selftest` (passed for real): a stranger's whole lifecycle as a script, with the compiled binary from an empty
   folder and no Bun on its PATH: `init`, `self-host` from nothing, smoke, `self-host` again as an update (nothing
   run twice, the secrets file unchanged), `backup`, `remove`, the nothing-left check. Against the fake Cloudflare
   by default; `--real` against a throwaway instance (`selfhost-check.<our domain>`) on our account, with our
   Cloudflare token through the target runner, removed at the end.
6. Run it for real, fix what differs from the fake, deploy to staging, then production.

**Wave 2, agents in worktrees, in parallel: merged, proven and live 2026-12-25.** They never reached Cloudflare,
GitHub or the vault; each proved its work against the fakes and in the gate; the lead merged, ran the gate and
deployed. Proofs, each a script: `bun run setup:selftest -- --from-nothing --yes --without
google,apple,access,alerts --target staging` (unattended, 3.1 minutes: every remove, nothing left, the 14-step walk,
smoke) and `bun run self-host:selftest -- --real --target staging` (install, update, a later release, a refused
skip, backup, remove); then staging and production, with the upgrade notes' steps (`setup mcp`, `setup cli`, `setup
docs-try`) on both, and `bun run doctor` ready on both. Left, needing a person once: `bun run admin login` in a
browser and `bun run mcp:connect -- --apply` in Claude Code (the owner); `bun run setup access` with added staff,
after the Shared token gets Access's permissions.

- **A. Operators' setup (stage 3), merged 2026-12-25:** the preflight, Cloudflare credentials from the cf/wrangler login, Turnstile's
  keys read back from Cloudflare.
- **B. Staff (stage 8), merged 2026-12-25:** staff managed in `/admin/users` (`ADMIN_EMAILS` the bootstrap list); per-person CLI
  sign-in through Remy ID's own OpenID Connect (its public client a setup item that round-trips) instead of the
  master secret; MCP connect without fnox.
- **C. People (stage 8), merged 2026-12-25:** email change by code, passkeys, an alert webhook, `/health?deep=1`.
- **D. App developers (stages 6 and 7), merged 2026-12-25:** the first-party choice on `apps.add`; the examples run in CI against a
  local Remy ID; Next.js (Auth.js) and browser-app examples; `/docs/try` (its public client a setup item); the docs'
  markdown as text and `llms-full.txt`, built at build time; a note on RS256/ES256.

**Wave 3, after wave 2:** the costs at 1M users and the flaky gate test (agents); retiring the legacy HMAC once
the logs show no use for a release cycle.

**Waits on the owner:** decisions 1–4, the `v0.1.0` tag, the client library's tag.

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
- [x] The Worker's rate-limit namespace ids per instance: each instance counts in its own block of 100,000
      (`rateLimitOffset` in the instance file, else derived from service and domain; ours pinned at 0, so 1001–1007
      and 2001–2007 stay), environments 1,000 apart inside it (`tests/instance.test.ts`).

### 3. Secrets without our vault

- [x] A `SecretStore` behind `vaultSet` / `vaultRemove` / the runner (`cli/secret-store.ts`), its kind named by the
      instance file (`"secrets": {"store": …}`; `REMY_ID_VAULT` for one run): the env store by default (the shell's
      environment over a `0600` `.remy-id/<target>.env` beside the instance file; a remove keeps the value in
      `.remy-id/<target>.removed.env` until `secrets:restore`), fnox (ours, with Sigillo picked when the keychain
      holds its tokens) and Sigillo as options. Cloudflare credentials from `CLOUDFLARE_API_TOKEN`, the account
      asked of Cloudflare (`--account` when the token can use several). `BETTER_AUTH_SECRET` is handed to the person
      once (where it is, and `--show-secret` in a terminal only). The staff screens say "the secrets store" and name
      the instance's.
- [x] Cloudflare credentials from the Void/cf login, and the Turnstile keys read back from Cloudflare rather than
      kept in the store. (`cli/cloudflare-login.ts`: wrangler's and cf's login, renewed; Void's own login is kept
      encrypted and is named, not read. `cli/turnstile-widget.ts`.)
- [x] Cross-platform prompts and openers (`cli/terminal.ts`): questions through `node:readline` with hidden input
      where the terminal can hide it, the platform's own opener, the clipboard only on macOS, a hung child's whole
      process tree stopped on any OS (`taskkill /T` on Windows, no `pgrep` needed); `~/.Trash` only on macOS. No
      `sh`, `stty` or `/dev/tty`.
- [x] `register:client` hands the app its credentials: printed once in a terminal, or `--json` on stdout, or
      `--out <file>` (`0600`); our sibling repos' vault folders and Worker secrets (`--target-folder`,
      `--target-dir`) only when asked.
- [x] A preflight before the walk: the token's permissions (`GET /user/tokens/verify` and a probe per API), the
      zone, Email Sending, the plan; a pre-filled token-creation link. (`bun run preflight`, `cli/preflight-checks.ts`;
      the plan through Email Sending's entitlement.)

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
- [x] Prompts and openers that work on Windows and Linux: stage 3's `cli/terminal.ts` (`readLine` and `waitEnter`
      are `node:readline`, no `sh` or `stty`).
- [x] The binary reads the operator's own `remy-id.instance.json` at run time (`cli/instance-file.ts`):
      `--instance <path>`, else `REMY_ID_INSTANCE`, else the current folder and each folder above it, else a
      checkout's own; from a checkout always that checkout's file (naming another is refused, so a command and the
      Void steps it runs agree). The one compiled in is never used for another operator (`src/lib/instance.ts`
      takes the found one first), and `remy-id init` writes a starter file (`cli/instance-init.ts`), from flags or
      questions in a terminal. The instance state and `.remy-id/` live beside the file found.

### 5. Self-host from a release

- [x] A target-neutral Worker bundle on each release (modules, assets, migrations, a manifest of bindings, crons,
      queues, rate limits): `bun run build:bundle` (`cli/build-bundle.ts`, format in `cli/bundle.ts`) builds a
      copy of the sources with a placeholder instance and turns Void's build output into `remy-id-worker.json.gz`
      with placeholders for every per-target value; the release workflow attaches it and its `.sha256`. The Worker
      reads the operator's instance from its `REMY_ID_INSTANCE_JSON` var (`src/lib/worker-site.ts`). Void wasn't
      asked for "deploy a prebuilt Worker artifact" (this change reaches nothing outside): the Void calls moved
      onto `cli/cloudflare-api.ts` instead (`cli/cloudflare-deploy.ts`: script upload with assets, D1 migrations
      recorded as Void records them, queues and consumers, crons, domain, secrets, email onboarding, D1 export),
      call for call with Void's executor, each tested against the fake Cloudflare (`cli/fake-cloudflare.ts`,
      `tests/cloudflare-deploy.test.ts`). A checkout's `bun run deploy` still uses Void.
- [x] `remy-id self-host --target <name>` from nothing (the walk, through the API outside a checkout), the same
      command updates (only new migrations, never a new `BETTER_AUTH_SECRET`), `remy-id remove` backs up first.
      Proven with the compiled binary from an empty folder against the fake Cloudflare: a first run, an update
      to a later bundle (one migration, no secret, no asset upload) and a refused skip past a floor. (`--domain`
      became `remy-id init --domain`, which writes the instance file self-host reads.)
- [x] The installed version recorded in D1 (`runtime_setting` `installed_release`, by self-host); a contract step
      names the lowest release it may upgrade from (`-- remy-id:upgrade-from <version>`, required by
      `tests/migrations.test.ts`), and self-host refuses to skip past it, naming the release to install first
      (`cli/bundle.ts` planUpdate; `--from <version>` for a database a checkout deployed).
- [x] `remy-id backup` (D1 export to a file) and a documented restore (Time Travel or an export):
      `docs/operations.md` and `/docs/run-your-own`.

- [x] Remove without a reachable Worker: the apps, MCP and email-code removes first ask the Worker's `/health`;
      when it doesn't answer, what they would delete goes with the D1 database (kept, and said so, with
      `--keep-data`).
- [x] A checkout's `bun run deploy` records the installed release too, so self-host never needs `--from` on it.
- [x] `bun run self-host:selftest`: a stranger's whole lifecycle with the compiled binary from an empty folder, no
      Bun on PATH (init, self-host from nothing, update, a later release, a refused skip past a floor, backup,
      remove, nothing left), and the bundle checked for this instance's names and ids. Passes against the fake
      Cloudflare (also in CI) and, on 2026-12-25, for real: `-- --real --target staging` made a throwaway instance
      (`selfhost-check-staging`) on our account with the binary alone, smoke passed, and it was removed with
      nothing left.

### 6. Docs for strangers

- [x] README rewritten for strangers (what it is, try it, self-host, add an app, licence); our operations notes move
      to `docs/operations.md`.
- [x] `/docs` pages through `@void/md` (already wired): quick start, add an app with any OIDC library (the issuer
      is `…/api/auth`, exactly; discovery, scopes, claims, lifetimes, PKCE, logout, `idp_hint` / `login_hint`,
      errors, EdDSA), notices (all five events), staff guide, MCP, security model, FAQ. Every fact checked against
      the code and a local sign-in with openid-client, jose, go-oidc and Authlib; `tests/docs.test.ts` renders each
      page and fails when discovery, the notice events or a lifetime drift from what the pages say.
- [x] `public/llms.txt` and a `skills/remy-id` agent skill (add sign-in to an app).
- [x] `/docs/try`: a public PKCE client (oauth4webapi from the issuer's discovery) that runs the whole sign-in
      against the site it is served from and shows the tokens decoded and verified; its client is the `docs-try`
      setup item (`bun run setup docs-try`, remove and restore from Web, CLI and MCP), not first party, with the
      consent screen.
- [x] The docs stay in English (the owner decided 2026-12-25: no translations); the 27 languages are for what a
      person signing in reads.
- [x] The docs' markdown served as text (`/docs.md`, `/docs/<page>.md`) and `/llms-full.txt`, made from the pages
      at build time by a Vite plugin (`cli/docs-text.ts`) and served as static files; `llms.txt` points at them.
- [x] The README's "Run your own" and `docs/operations.md` updated for self-host from a release (stage 5), and
      `run-your-own.md` for it and for environment-variable secrets (stage 3). (The `remy-id` binary, stage 4: the
      README's install note and `docs/operations.md`'s commands, done.)

### 7. App developers

- [x] Per-app registration credentials in place of the `BETTER_AUTH_SECRET` HMAC on `POST /api/clients`
      (`src/lib/registration-credentials.ts`): staff issue one for a client id (`clients.credentials.issue`, on
      `/admin/clients`, `bun run admin clients issue-credential`), shown once and stored as a SHA-256; the app sends
      it as `Authorization: Bearer remyid_reg_…`. It registers or updates that one client only, can't touch staff's
      settings (staff only, consent, test sign-in, first party, scopes beyond OpenID Connect, service clients), and
      reaches no other procedure. Revoking it (`clients.credentials.revoke`) or deleting its client stops it at once.
      Documented on `/docs/add-sign-in` and in `clients/README.md`. `register:client` is unchanged: it is staff's
      tool and already calls `clients.register` through the signed oRPC client, not the HMAC (and the unity ratchet
      keeps the CLI off `/api/clients`).
- [ ] Retire the legacy HMAC on `POST /api/clients` once no app sends it: each use is logged as `rest.legacy_hmac`;
      when the logs show none for a release cycle, issue the remaining apps credentials, remove the HMAC path from
      `src/app/rest-face.ts` (and `legacy-hmac` from `src/lib/access.ts`), and say so in `CHANGELOG.md`.
- [x] The `staff` claim only for first-party clients (`client_policy.firstParty`, `src/lib/staff-claim.ts`): in the
      ID token through an oauth-provider extension, at userinfo by the token's client id. Every client registered
      before the flag was marked first party by its migration; new registrations start without it unless staff say
      so (`--first-party`, the checkbox on `/admin/clients`, `bun run admin clients first-party <id>`).
- [x] A first-party choice on `apps.add` / `apps.update` (`/admin/apps`, `bun run setup app -- --first-party |
      --not-first-party`): off for a new app; it marks every client of the app.
- [ ] A consent screen by default for clients that aren't first party (today web clients skip it by default, as
      the operator's own apps did): a decision for the owner before outside apps register.
- [ ] The client library released (`clients-vX.Y.Z`, the owner's), then on crates.io and npm; the token verifier as
      its own TS package; Tauri 2 support or a clear "Tauri 3 alpha" note pointing at the core crate.
- [x] Runnable examples in `examples/`, set by environment variables, with pinned dependencies and a README each:
      a Node web app (Hono with openid-client 6), an API checking access tokens (jose), Python (Authlib with Flask)
      and Go (go-oidc). `bun run examples:check` (local only) signs in through each against a local Remy ID; Go and
      the Python sign-in are skipped with a reason when the tools aren't installed.
- [x] Examples run in CI against a local Remy ID (the `examples` job, Go and Python 3.13,
      `REMY_ID_EXAMPLES_REQUIRE_ALL=1`), and more of them: Next.js with Auth.js, a browser app with a backend for
      frontend.
- [x] AppAuth examples for iOS and Android: dropped (the owner decided 2026-12-25). Remy apps sign in through the
      shared client in `clients/`.
- [x] Discovery says only what registration can do (`src/lib/discovery-spec.ts`): token and revocation auth
      `none` and `client_secret_basic`, introspection `client_secret_basic`, no JWT client-auth algorithms, no
      `private_key_jwt` or `client_secret_post`, `backchannel_logout_supported: false`; the same at all four
      discovery addresses.
- [x] Look into RS256/ES256 next to EdDSA for .NET and Spring: `docs/signing-algorithms.md` (neither verifies
      EdDSA today; Better Auth 1.7 signs every ID token with one algorithm; per-client choice waits on 1.8).
- [ ] RS256 per app beside EdDSA once Better Auth 1.8 is released (`docs/signing-algorithms.md`: the key schedule
      per algorithm, a registration field, discovery).

### 8. Operators and the people signing in

- [ ] Operator settings (name, logo, colours, support address, privacy and terms links, sender name) in
      `runtime_setting`, through `public.config` and an audited admin procedure; "contact an administrator" names
      the support address (the security emails' help line too: `notice_help`, its own message for this); privacy
      and terms on `/sign-in`, `/consent`, the footer and discovery.
- [x] Staff managed from `/admin/users` (`ADMIN_EMAILS` the bootstrap list; `users.staff.*`, table `staff_member`,
      migration `20261225021947`; one staff check, `isStaff` in `src/lib/staff.ts`, on the D1 primary), per-person
      CLI sign-in through Remy ID's own OpenID Connect (setup item `cli`: the public client `<worker>-cli`, loopback
      and PKCE, `bun run admin login`, tokens in `.remy-id/<target>.sign-in.json`; signing with the master secret
      stays for automation), an MCP connect command without fnox (`bun run mcp:connect`; `remy-id-mcp` a public
      client). Access's staff policy follows Remy ID's staff through `bun run setup access` (the Worker holds no
      Cloudflare token). Tested in `tests/staff.test.ts`, `tests/cli-sign-in.test.ts`, `tests/mcp-connect.test.ts`.
- [x] Security emails to the person (`src/lib/account-notices.ts`): the address changed (to the old and the new
      address), Google or Apple connected (from `/account`, linked at sign-in, or moved by a staff merge) or
      removed (`/account`, or Apple's notices), the account deleted (by the person or staff) or merged. In the
      person's language (27), plain text, what happened and when (UTC), what to do if it wasn't them, never a link
      or a code; sent after the change, and a passing failure is retried on the `sign-in-codes` queue (an audit
      row only for one given up on). Tested in `tests/account-notices.test.ts` and `tests/account-methods.test.ts`.
- [x] Data export: `account.export` ("Download my data" on `/account`, a JSON file): profile, sign-in methods (no
      tokens), sessions, consents and the person's own audit rows (no staff words), sessions and activity capped
      at `EXPORT_LIMITS` and marked `truncated`. Their own sign-in history on `/account`: `account.signIns.list`,
      paged by keyset on the new `audit_log_actorEmail_createdAt_id_idx` (migration `20261224142742`), checked by
      a query-plan test (`tests/account-data.test.ts`). Both follow the current address: rows under an earlier
      address stay under it.
- [x] Email change by code (`account.email.change.start` / `.confirm`: Better Auth's emailOTP change-email server
      side, fresh sign-in, no staff address, a taken address answered the same, the sign-in codes' rate limits, both
      addresses told, apps get `identifier-changed`), then passkeys (Better Auth's passkey plugin, relying party =
      the address reached; add and name on `/account`, sign in on `/sign-in`, `account.passkeys.list/rename/remove`,
      never the last way in, notices on add and remove, moved on merge). Proof: `tests/email-change.test.ts`,
      `tests/passkeys.test.ts`.
- [x] Drop `audit_log_actorEmail_idx` one deploy after `audit_log_actorEmail_createdAt_id_idx` is live: the new
      index answers the admin search's exact actor too (expand/contract; migration `20261225011850`).
- [x] An alert webhook as a second channel (the `alerts` setup item, round-tripping; signed, retried) and
      `/health?deep=1` (database, KV, email, queues, keys, installed release; smoke checks it).
- [ ] The Cloudflare plan and costs written down (at 1M users).

### 9. Trust files (after decision 1)

- [ ] LICENSE, SECURITY.md, `/.well-known/security.txt`, CONTRIBUTING.md, issue templates.

### Parked

- A multi-tenant hosted service (tenants, per-tenant issuer, brand and staff): only if the owner wants Remy ID as a
  service others sign up to (decision 2).
