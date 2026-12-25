# Remy ID

Remy ID is a small, standard OpenID Connect identity provider that runs on Cloudflare. People sign in once, with a
code sent to their email, with Google or with Apple, and every app connected to it learns who they are: a stable
ID, a verified email address, a name and a language. It answers only _who is this person?_ Each app keeps its own
roles, teams and permissions. Any OpenID Connect library works with it; no SDK is needed.

## What it does

- **No passwords.** Six-digit sign-in codes by email, Sign in with Google, and Sign in with Apple, including native
  Sign in with Apple on iPhone without a browser.
- **Standard OpenID Connect and OAuth 2.1:** discovery, authorization code with PKCE, refresh token rotation,
  short-lived JWT access tokens for an app's own API, sign-out, and EdDSA signing keys that rotate themselves.
- **Notices to apps:** when a person is disabled, enabled, deleted, merged or changes their email address, Remy ID
  tells every app they used, with signed Security Event Tokens, retried until they arrive.
- **27 languages** on the sign-in pages and in emails, including Arabic, Persian and Urdu written right to left.
- **For staff:** an admin area for apps, accounts, staff, the audit log and signing keys, the same actions from a
  command line each person signs in to as themselves (`remy-id admin login`), and an MCP server so staff can look
  after it from an AI assistant, connected with no secret (`remy-id mcp connect`).
- **Install, update and undo in one command each:** `remy-id self-host` sets a new Remy ID up from a release on
  your Cloudflare account, the same command updates it, and everything it creates has an equally complete remove.

## Try it

Run it on your computer. You need [mise](https://mise.jdx.dev) (or Bun and Node.js), and no secrets:

```sh
git clone https://github.com/joeblew999/remy-id && cd remy-id
mise install && bun install
bunx vp dev
```

Open the address it prints and sign in with any email address. No email is sent: the code appears in the local inbox,
whose address the server prints as `Email inbox:`. The docs are at `/docs` and the discovery document at
`/api/auth/.well-known/openid-configuration`.

## Add your app

Read **Add sign-in to your app** at `/docs/add-sign-in` on the Remy ID you use (source:
[src/pages/docs/add-sign-in.md](src/pages/docs/add-sign-in.md)). In short: ask its staff to register your app, set
your library's issuer to `https://<the Remy ID's address>/api/auth` exactly, and use the authorization code flow
with PKCE. Runnable apps for Node.js, Python and Go are in [examples/](examples/). An app whose setup script
registers it gets a registration credential from staff, never Remy ID's own secret. Native apps:
[src/pages/docs/native-apps.md](src/pages/docs/native-apps.md). Notices:
[src/pages/docs/notices.md](src/pages/docs/notices.md). AI agents can use [`llms.txt`](public/llms.txt) and the
[`remy-id` skill](skills/remy-id/SKILL.md).

## Run your own

Remy ID runs on your own Cloudflare account (Workers Paid plan) and domain, installed from a release with one
command and updated with the same one. With the `remy-id` program ([below](#install-the-remy-id-command)) and a
Cloudflare API token (or a `wrangler login` on this computer), in an empty folder:

```sh
remy-id init --domain example.com          # your settings: remy-id.instance.json
export CLOUDFLARE_API_TOKEN=…
remy-id preflight --target staging         # can the token do everything? changes nothing
remy-id self-host --target staging         # from nothing to fully set up; run it again to update
```

`preflight` checks the token against everything the setup will do and, when a permission is missing, names it and
links to Cloudflare's token form with what is needed filled in; `self-host` runs it first too.

`self-host` downloads the release's prebuilt server, checks its checksum, and creates everything on your account:
the database, cache, queues, the service on `remy-id-staging.example.com`, email sending, the secrets, the bot check
and, when you choose them, Google, Apple and Cloudflare Access. An update runs only the new database changes and
never replaces the server's secret. `remy-id backup` exports the database to a file, and `remy-id remove` takes a
whole environment down again, backing it up first. No secrets vault is needed: what the setup makes is kept in
`.remy-id/<environment>.env`, readable by you only. Read **Run your own Remy ID** at `/docs/run-your-own`
([source](src/pages/docs/run-your-own.md)) for what it needs, which steps need a person, and how to restore.

## Install the remy-id command

The operator commands (`preflight`, `self-host`, `setup`, `doctor`, `admin`, `smoke`, `logs`, `deploy`, `backup`,
`remove`, `mcp`) come
as one `remy-id` program for macOS, Linux and Windows, attached to each
[GitHub release](https://github.com/joeblew999/remy-id/releases) from 0.1.0 with the server bundle it installs, with
no Bun or Node.js needed. Install it with `mise use github:joeblew999/remy-id`, or download the file for your system
and check it against the release's `SHA256SUMS`. Run `remy-id --help` to start; what changed in each release, and how
to upgrade, is in [CHANGELOG.md](CHANGELOG.md).

## For maintainers

How we build, deploy and operate Remy ID (live addresses, every command, setup, staging, upgrades) is in
[docs/operations.md](docs/operations.md); the repository's rules are in [AGENTS.md](AGENTS.md) and the plans in
[plans/](plans/README.md).

## Licence

The server is licensed under AGPL-3.0-or-later. The app-side client library in [`clients/`](clients/README.md) is
licensed under MIT.
