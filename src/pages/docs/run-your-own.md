---
title: Run your own Remy ID
nav: Run your own
order: 4
---

# Run your own Remy ID

Deploy Remy ID to your own Cloudflare account with the standalone `remy-id` binary from [GitHub Releases](https://github.com/joeblew999/remy-id/releases) (no Bun, Node, or checkout required).

## The 5 commands

| Command                              | What it does                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remy-id setup --domain example.com` | Install or update Remy ID from nothing (writes `remy-id.instance.json`, provisions Cloudflare, deploys, configures email, secrets, and Turnstile) |
| `remy-id status`                     | Live check: `/health`, public pages, OIDC/JWKS, default-deny security, HTTP headers, and Turnstile (needs no secrets)                             |
| `remy-id admin <area> <action>`      | Manage apps, OAuth clients, users, signing keys, and audit log (pass `--help` to any command)                                                     |
| `remy-id deploy`                     | Deploy a Worker update (`--target staging` first, then production)                                                                                |
| `remy-id logs`                       | Read Cloudflare Workers Logs (last 7 days)                                                                                                        |

Every command accepts `--target <name>` (`production` or `staging`) and `--help`.

## First-time install

1. Download `remy-id` for your OS from [GitHub Releases](https://github.com/joeblew999/remy-id/releases).
2. Authenticate with Cloudflare (`CLOUDFLARE_API_TOKEN` or `wrangler login`).
3. Run:

```sh
remy-id setup --domain example.com --target staging
```

`remy-id setup` creates `remy-id.instance.json`, provisions D1, KV, queues, email sending, Turnstile, and the Worker, and verifies the live deployment. Run the same command again to update — completed steps are skipped and existing data is kept.

## Day-to-day operations

- **Check health & security:** `remy-id status` (or `remy-id status --target staging`)
- **Inspect deep drift:** `remy-id setup status --target staging`
- **Add Google / Apple / MCP:** `remy-id setup google`, `remy-id setup apple`, `remy-id setup mcp`
- **Register an app or OAuth client:** `remy-id admin clients register --help` (or use `/admin/apps`)
- **Tear down a non-production environment:** `remy-id setup --remove-all --target staging` (backs up D1 first; never allowed on protected production)
- **Backups and restore:** D1 Time Travel restores to any minute of the last 30 days, and `remy-id setup --remove-all` exports a `.sql` backup to `.remy-id/backups/` before removing anything.
