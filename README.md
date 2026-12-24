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
- **For staff:** an admin area for apps, accounts, the audit log and signing keys, the same actions from a command
  line, and an MCP server so staff can look after it from an AI assistant.
- **Setup that undoes itself:** one command sets a new Remy ID up from nothing on your Cloudflare account, and
  everything it creates has an equally complete remove.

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

Remy ID runs on your own Cloudflare account (Workers Paid plan) and domain. Read **Run your own Remy ID** at
`/docs/run-your-own` ([source](src/pages/docs/run-your-own.md)) for what it needs today, what the setup command does
and which steps need a person. No secrets vault is needed: the setup reads a Cloudflare API token from your
environment and keeps what it makes in `.remy-id/<environment>.env`, readable by you only, beside your settings file
(`remy-id.instance.json`; `remy-id init` writes one). A one-command install from a release is planned.

## Install the remy-id command

The operator commands (`setup`, `doctor`, `admin`, `smoke`, `logs`, `deploy`) come as one `remy-id` program for
macOS, Linux and Windows, attached to each [GitHub release](https://github.com/joeblew999/remy-id/releases) from
0.1.0, with no Bun or Node.js needed. Install it with `mise use github:joeblew999/remy-id`, or download the file for
your system and check it against the release's `SHA256SUMS`. Run `remy-id --help` to start; what changed in each
release, and how to upgrade, is in [CHANGELOG.md](CHANGELOG.md).

## For maintainers

How we build, deploy and operate Remy ID (live addresses, every command, setup, staging, upgrades) is in
[docs/operations.md](docs/operations.md); the repository's rules are in [AGENTS.md](AGENTS.md) and the plans in
[plans/](plans/README.md).

## Licence

The server is licensed under AGPL-3.0-or-later. The app-side client library in [`clients/`](clients/README.md) is
licensed under MIT.
