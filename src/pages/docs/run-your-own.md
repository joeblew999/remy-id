---
title: Run your own Remy ID
description: What running your own Remy ID needs, the one command that installs and updates it from a release, which steps need a person, and how to back it up and restore it.
order: 4
nav: Run your own
---

# Run your own Remy ID

Remy ID runs on Cloudflare, on your own account and your own domain. One command installs a release there, and the
same command updates it later.

[[toc]]

## What you need

**A Cloudflare account on the Workers Paid plan.** Remy ID uses:

- **Workers**, with cron triggers (cleanup, key rotation, health checks, notice retries) and rate limiting;
- **D1** for its database, with read replicas;
- **KV** for short-lived caches;
- **Queues** for sign-in code retries, notices to apps and provider revocations;
- **Email Sending** for sign-in codes, from Remy ID's own hostname;
- **Analytics Engine** for sign-in and token counts;
- **Turnstile** against bots on the sign-in page;
- optionally **Zero Trust** (Cloudflare Access in front of the admin area; the free tier is enough).

**A domain whose DNS is on Cloudflare.** Remy ID gets its own hostname, such as `remy-id.example.com`, and sends
email from it.

**For sign-in providers (optional):** a Google Cloud project for Sign in with Google, and an Apple Developer
account for Sign in with Apple.

**On your computer:** the `remy-id` program for macOS, Linux or Windows, from a
[release](https://github.com/joeblew999/remy-id/releases) (`mise use github:joeblew999/remy-id`, or download the
file for your system and check it against the release's `SHA256SUMS`), and a Cloudflare API token for the account
that holds your domain, or a `wrangler login` on this computer. Nothing else: no copy of the source code, no Bun or
Node.js and no secrets vault.

## Install

In an empty folder:

```sh
remy-id init --domain example.com
export CLOUDFLARE_API_TOKEN=…
remy-id preflight --target staging
remy-id self-host --target staging
```

`remy-id init` writes your settings file, `remy-id.instance.json`: your domain, the service's name (`remy-id` unless
you choose another) and its environments, `production` (protected: never removed by a script) and `staging`. Each
environment's hostname follows from them: `remy-id.example.com` and `remy-id-staging.example.com`.

Two installations on one Cloudflare account keep their sign-in rate limits apart: each counts in its own block of
rate-limit ids, picked from its name and domain. In the rare case two installations land on the same block, set
`"rateLimitOffset"` in one settings file to another multiple of 100000.

`remy-id preflight` checks, before anything changes, that the token can do everything the setup needs
([Check the token first](#check-the-token-first)). `remy-id self-host` runs the same check first, then downloads the
release that matches the program's version, checks it against the release's checksum, and walks the environment
from nothing to fully set up ([The walk](#the-walk)). It needs the environment
named, even the first one, so it never starts by accident. Try it on `staging` first, then run it again with
`--target production`.

To install a release file you already have, add `--bundle <file>` (its `.sha256` file beside it). Without a terminal,
pass the staff list with `--admin <emails>`, approve the email DNS records with `--onboard-email`, and choose the
optional steps with `--with` and `--without`.

## Check the token first

`remy-id preflight --target <environment>` checks the Cloudflare token against everything the setup will do, and
changes nothing. Each check is a harmless read:

- the token itself (a user token or an account token, and active) and the account it can use;
- each part of Cloudflare the setup uses: Workers, D1, KV, Queues and Turnstile on the account, and on your domain
  its DNS, Workers routes and Email Sending (Access too, with `--with access`);
- your domain: on this account, and active;
- Email Sending: available on the account (it needs the Workers Paid plan).

When the token lacks a permission, the preflight names each one and prints a link to Cloudflare's token form with
everything the setup needs filled in. The form can't fill in Turnstile, so add **Account → Turnstile → Edit** by
hand, and you may narrow the zone permissions to your domain. Create the token, set `CLOUDFLARE_API_TOKEN` to it,
and run the preflight again. It exits with 0 when ready and 1 when not, and `--json` gives the report as JSON for
scripts. The walk runs it as its first step and stops before changing anything when the token isn't ready
(`--skip-preflight` skips it).

## Your secrets

The setup keeps what Cloudflare can't give back (the server's secret, the staff list, the sign-in providers' keys)
in plain files on your computer, so nothing else needs installing:

- **Your Cloudflare API token** comes from your environment: `export CLOUDFLARE_API_TOKEN=…` before you run the
  setup. The setup asks Cloudflare which account the token belongs to; if it can use more than one, add
  `--account <id>` or set `CLOUDFLARE_ACCOUNT_ID`.
- **Or your `wrangler login`:** without `CLOUDFLARE_API_TOKEN`, the setup uses the login that `wrangler login` (or
  `cf auth login`) left on this computer, renews it when it has expired, and says which login it used. It can't read
  a login kept in the system keychain. A login's token may lack a permission the setup needs (often DNS): the
  preflight says so, and an API token from its link takes the login's place.
- **What the setup makes or is given** is written to `.remy-id/<environment>.env`, beside your settings file. The
  file is readable by you only, and its folder tells git to ignore it. A value set in your shell wins over the file.
- **The one value to keep safe** is `BETTER_AUTH_SECRET`, which signs every session and token. The setup says where
  it is; copy it into your password manager or back the file up. To see it once, in a terminal, add
  `--show-secret`.
- **Removing an item** moves its values to `.remy-id/<environment>.removed.env`, and `remy-id setup restore-secrets`
  puts them back.
- **The ids Cloudflare gives** your database and cache are recorded in `instance-state/` beside your settings file.
  Keep that folder with it.
- **Turnstile's keys** are not kept in the file: the setup reads them back from your Turnstile widget on Cloudflare
  whenever it needs them.

These files are the default when the settings file names no store. If your team already keeps its secrets in a
secrets manager, the settings file can name that store instead (`"secrets": {"store": …}`).

## The walk

`remy-id self-host --target <environment>` takes a Remy ID from nothing to fully set up, in this order. Each step
looks first and skips what is already done, so you can run it again at any time:

1. **Secrets and preflight:** checks that your Cloudflare token is there, finds its account, and checks that it can
   do everything that follows ([Check the token first](#check-the-token-first)).
2. **Core secrets:** makes the server's secret and asks for the staff list (the email addresses of the people who
   may use the admin area), and keeps both in your secrets file.
3. **Email:** prepares the sending hostname for Email Sending. It asks before it adds the DNS records.
4. **First deploy:** the database and its tables, the cache, the queues, the service with the release's code and
   files, its hostname and its schedules.
5. **Core secrets on the server.**
6. **Turnstile:** creates its widget, or reads the keys of the one already there.
7. **Google** (asked): walks you through the Google Cloud console, then checks with Google.
8. **Apple** (asked): sets up Sign in with Apple with your Apple Developer account.
9. **MCP:** registers the connector staff use from AI assistants (`remy-id mcp connect` adds it to one, with no
   secret).
10. **Command-line sign-in:** registers the sign-in staff use for the admin command line (`remy-id admin login`).
11. **Cloudflare Access** (asked): one-time PIN sign-in in front of the admin area.
12. **Smoke checks:** the live site answers as it should.

Then sign in at `https://<your hostname>/sign-in` with an address from the staff list, and open the admin area.
Staff add and remove more staff there, under **Users → Staff**.
`remy-id doctor --target <environment>` reports what is set up and the next command to run. To stop after one step,
add `--until <step>` (for example `--until deploy`).

## Updating

Install the new `remy-id` (`mise up` when mise installed it, or download it), read the release's upgrade notes in
its changelog, then run the same command:

```sh
remy-id self-host --target staging
remy-id self-host --target production
```

An update runs only the database changes the new release adds, before its code goes live, and keeps everything
else: the server's secret is never replaced, so nobody is signed out, and the accounts, apps and keys stay as they
are. The release you run is recorded in the database.

A release goes forward only. Now and then a release removes something an older one still reads. Such a release names
the oldest release it can update, and `self-host` refuses to skip past it and says which release to install first.

## Backups and restore

**A backup file.** `remy-id backup --target <environment>` exports the whole database (every account, session, app
and key) to `.remy-id/backups/<database>-<time>.sql`, readable by you only. The database holds other queries for
the few seconds the export takes. `--out <folder>` writes it elsewhere. Keep backups as safe as the secrets file:
they hold the same people's data.

**Restore to a minute in the last 30 days.** D1 keeps every change for 30 days (Time Travel), so most mistakes need
no backup file. Find the bookmark for a time, then restore to it:

```sh
curl -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/d1/database/<database id>/time_travel/bookmark?timestamp=2026-12-24T10:00:00Z"
curl -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/d1/database/<database id>/time_travel/restore?bookmark=<bookmark>"
```

The database id is in `instance-state/`. Restoring replaces the database in place, and the answer names the
bookmark from just before the restore, so a restore can be undone the same way.

**Restore from a backup file.** The file holds the tables as well as the rows, so it goes into an empty database
of the same name (`remy-id-staging-db` for `staging`). With Cloudflare's own command-line tool:

```sh
npx wrangler d1 create remy-id-staging-db
npx wrangler d1 execute remy-id-staging-db --remote --file .remy-id/backups/<backup>.sql
remy-id self-host --target staging
```

`self-host` finds the database by its name, sees which release and database changes it holds, and deploys onto it.
To restore over a database that still exists, use Time Travel instead, or remove the environment first.

## Removing

`remy-id remove --target staging` removes a whole environment: everything the walk created, newest first, then it
checks that nothing is left. It backs the database up first (`--no-backup` skips that; `--keep-data` keeps the
database). It asks you to type the environment's hostname, and it never removes a protected environment.

## What needs a person

The walk pauses only where there is no API for the step:

- **The Cloudflare API token:** creating it in the Cloudflare dashboard (the preflight's link fills in the form) and
  setting it in your shell, or logging in once with `wrangler login`.
- **The staff list:** typing the first staff email addresses.
- **Email DNS:** approving the records for the sending hostname. The setup shows them and asks first.
- **Google:** creating the OAuth client in the Google Cloud console. The setup opens the right pages and checks the
  result with Google.
- **Apple:** creating the Services ID and key in the Apple Developer account.
- **Zero Trust:** turning it on once in the Cloudflare dashboard, and giving the API token the Access permissions.

## From the source code

Maintainers, and anyone who changes Remy ID, run the same commands from a copy of the source code with Bun and
Node.js (`bun run setup -- --target <environment>`, `bun run deploy`): the deploy then builds the service from the
source and runs the full test suite first. Put your own settings in the copy's `remy-id.instance.json` first: it comes
with its maintainers' domain and store.
