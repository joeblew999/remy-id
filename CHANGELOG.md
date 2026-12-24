# Changelog

Every release of Remy ID: the server (the Worker) and the `remy-id` command. The client library in
`clients/` is released on its own (`clients-vX.Y.Z` tags, `clients/README.md`).

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Each release has an **Upgrade notes**
section: what an operator must do, in order, when moving to it from the release before. A release
tag is `vX.Y.Z`; the release workflow checks that it matches the `version` in `package.json`.

## [Unreleased]

The first versioned release, 0.1.0. Everything below is what exists today.

### Added

- **The `remy-id` command**, one standalone binary per OS (macOS arm64 and x64, Linux x64 and arm64,
  Windows x64) with no Bun, Node or checkout needed: `setup`, `doctor`, `admin`, `smoke`, `logs` and
  `deploy`, each with `--help` and `--version`. Built by `bun run build:cli`; each GitHub release
  carries the binaries and `SHA256SUMS`, installable with `mise use github:joeblew999/remy-id`.
  Every command picks its target with `--target <name>` through the same target runner as the
  `bun run` scripts. `deploy` and the steps that run Void from source (`void secret`, `void email`,
  `void db execute`) still need a Remy ID checkout and say so.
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

### Changed

- A bare `setup` prints its help. The walk starts only on a target named with `--target` (the
  default environment too: `bun run setup -- --target <name>`), or after a person types the
  target's name in a terminal.
- The MCP server reports Remy ID's version instead of `1.0.0`.

### Upgrade notes

- Run the walk as `bun run setup -- --target <name>` (or `remy-id setup --target <name>`): a bare
  `bun run setup` now prints help instead of starting the walk on the default environment.
- Scripts that ran the walk or the selftest unattended must answer the optional steps up front with
  `--with` or `--without`; without them the run stops at the first question instead of skipping it.
- A checkout that recorded D1 and KV ids in `src/lib/cloudflare-ids.ts` now keeps them in
  `instance-state/<service>.<domain>.json`; the next deploy looks them up by name and writes the
  file. Commit it.
- Removing an unprotected environment asks for its address (not its name) unless `--yes`.
- Nothing changes in the database or the Worker's secrets.
