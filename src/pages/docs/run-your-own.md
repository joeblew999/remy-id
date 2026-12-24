---
title: Run your own Remy ID
description: What running your own Remy ID needs today, what the setup command does, which steps need a person, and the one-command install that is planned.
order: 4
nav: Run your own
---

# Run your own Remy ID

Remy ID runs on Cloudflare, on your own account and your own domain. This page says honestly what that takes
today.

[[toc]]

## Where it stands

Today you run Remy ID from a copy of its source code, with the same tools its maintainers use. It works, and every
step the setup takes can be undone, but it is not yet a product you install with one command. That is planned
([below](#coming-next)).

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

**A domain whose DNS is on Cloudflare.** Remy ID gets its own hostname, such as `id.example.com`, and sends email
from it.

**For sign-in providers (optional):** a Google Cloud project for Sign in with Google, and an Apple Developer
account for Sign in with Apple.

**On your computer:** git, Bun and Node.js, and a Cloudflare API token for the account that holds your domain. No
secrets vault is needed ([Your secrets](#your-secrets)).

## Your secrets

The setup keeps what Cloudflare can't give back (the server's secret, the staff list, the sign-in providers' keys)
in plain files on your computer, so nothing else needs installing:

- **Your Cloudflare API token** comes from your environment: `export CLOUDFLARE_API_TOKEN=…` before you run the
  setup. The setup asks Cloudflare which account the token belongs to; if it can use more than one, add
  `--account <id>` or set `CLOUDFLARE_ACCOUNT_ID`.
- **What the setup makes or is given** is written to `.remy-id/<environment>.env`, beside your settings file
  (`remy-id.instance.json`). The file is readable by you only, and its folder tells git to ignore it. A value set in
  your shell wins over the file.
- **The one value to keep safe** is `BETTER_AUTH_SECRET`, which signs every session and token. The setup says where
  it is; copy it into your password manager or back the file up. To see it once, in a terminal, add
  `--show-secret`.
- **Removing an item** moves its values to `.remy-id/<environment>.removed.env`, and `bun run secrets:restore` puts
  them back.

These files are the default when the settings file names no store. If your team already keeps its secrets in a
secrets manager, the settings file can name that store instead (`"secrets": {"store": …}`). A copy of the source code
comes with its maintainers' settings file, which names their own domain and store: put your own settings in it first.

## The walk

`bun run setup -- --target <environment>` takes a new Remy ID from nothing to fully set up, in this order. It needs
the environment named, even the first one, so it never starts by accident. Each step looks first and skips what is
already done, so you can run it again at any time:

1. **Secrets:** checks that your Cloudflare API token is there and finds its account.
2. **Core secrets:** makes the server's secret and asks for the staff list (the email addresses of the people who
   may use the admin area), and keeps both in your secrets file.
3. **Email:** prepares the sending hostname for Email Sending.
4. **First deploy:** the database, caches, queues, the service and its domain.
5. **Core secrets on the server.**
6. **Turnstile:** creates its widget.
7. **Google** (asked): walks you through the Google Cloud console, then checks with Google.
8. **Apple** (asked): sets up Sign in with Apple with your Apple Developer account.
9. **MCP:** registers the connector staff use from AI assistants.
10. **Cloudflare Access** (asked): one-time PIN sign-in in front of the admin area.
11. **Smoke checks:** the live site answers as it should.

Then sign in at `https://<your hostname>/sign-in` with an address from the staff list, and open the admin area.

Everything the walk creates has an equally complete remove. `bun run setup -- --remove-all --target <name>` takes
a whole second environment down again and checks that nothing is left. It refuses the main one.

## What needs a person

The walk pauses only where there is no API for the step:

- **The Cloudflare API token:** creating it in the Cloudflare dashboard and setting it in your shell.
- **The staff list:** typing the first staff email addresses.
- **Email DNS:** approving the records for the sending hostname. The setup shows them and asks first.
- **Google:** creating the OAuth client in the Google Cloud console. The setup opens the right pages and checks the
  result with Google.
- **Apple:** creating the Services ID and key in the Apple Developer account.
- **Zero Trust:** turning it on once in the Cloudflare dashboard, and giving the API token the Access permissions.

## Coming next

A release you install with one command: a `remy-id` program for macOS, Linux and Windows that sets up a Remy ID on
your own Cloudflare account from a release, with your domain and your settings. The same command updates it,
applying only new database changes and never replacing its secret, and removing it makes a backup first.
