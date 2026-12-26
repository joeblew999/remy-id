---
title: Run your own Remy ID
nav: Run your own
order: 4
---

# Run your own Remy ID

Remy ID runs on your own Cloudflare account (Workers, D1, KV, Queues, Email Sending, Turnstile).

## The 5 commands

Developers and operators use the exact same 5 commands, each accepting `--target <name>` (`production` or `staging`) and `--help`:

| Command  | What it does                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------ |
| `setup`  | Provision Cloudflare resources, email sending, secrets, Turnstile, Google/Apple/MCP, or tear down (`--remove-all`)       |
| `status` | Live check: `/health`, public pages, OIDC/JWKS, default-deny security, HTTP headers, and Turnstile (needs no secrets)    |
| `admin`  | Manage apps, OAuth clients, users, signing keys, and audit log (auto-generated from the oRPC contract; same as `/admin`) |
| `deploy` | Run full CI gate, deploy the Worker, sync missing secrets, and check live status                                         |
| `logs`   | Read Cloudflare Workers Logs (last 7 days)                                                                               |

## Deploy your own server (`server/`)

1. Clone the repository and install tools ([mise](https://mise.jdx.dev)):

```sh
git clone https://github.com/joeblew999/remy-id && cd remy-id
mise install && bun install
```

2. Edit `remy-id.instance.json` with your domain and environments, authenticate with Cloudflare (`CLOUDFLARE_API_TOKEN` or `wrangler login`), and run:

```sh
bun run setup -- --target staging
bun run deploy -- --target staging
bun run status -- --target staging
bun run deploy
bun run status
```

3. Register an app and deploy the matching Cloudflare Worker API (`apps/protected-api/`) and mobile app (`apps/mobile/`):

```sh
bun run setup -- app add my-app --name "My App" --ios com.example.myapp --no-apple --android com.example.myapp --desktop-loopback
cd apps/protected-api && npm install && npm run deploy
cd ../mobile && npm install && npm run build && npm run ios
```

## Day-to-day operations (no checkout or Bun needed)

Download the standalone `remy-id` binary from [GitHub Releases](https://github.com/joeblew999/remy-id/releases) (or use the `/admin` web UI):

- **Check any live instance (zero config):** `remy-id status --url https://id.example.com`
- **Inspect command flags:** `remy-id admin clients register --help`
- **Manage apps, clients, users, keys:** `remy-id admin --target staging` or `/admin`
- **Read Worker logs:** `remy-id logs --target staging`
- **Tear down a non-production environment:** `remy-id setup --remove-all --target staging` (exports a `.sql` backup to `.remy-id/backups/` first; never allowed on protected production)
- **Backups and restore:** D1 Time Travel restores to any minute of the last 30 days.
