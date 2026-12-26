# `cli/`

Nothing in this folder is generated — every file is TypeScript executed by Bun (and bundled into the standalone `remy-id` binary by `cli/cloudflare/build-cli.ts`).

## Top-level entrypoints (`cli/*.ts`)

| File                           | Command                            | Purpose                                                                 |
| ------------------------------ | ---------------------------------- | ----------------------------------------------------------------------- |
| `admin.ts` + `contract-cli.ts` | `bun run admin`                    | Auto-generated admin CLI straight from `src/contract/` + Zod v4 schemas |
| `self-host.ts`                 | `remy-id self-host`                | Zero-config Cloudflare provisioning + updates                           |
| `deploy.ts`                    | `bun run deploy`                   | Gate → deploy → auto-sync missing Worker secrets → live smoke           |
| `check-live.ts`                | `bun run smoke`                    | Live external smoke test                                                |
| `verify-security.ts`           | `bun run verify:security`          | Live 19-check security posture audit                                    |
| `setup.ts`                     | `bun run setup` / `bun run doctor` | Readiness/drift report & provider setup                                 |
| `backup.ts`                    | `bun run backup`                   | Export D1 database to timestamped `.sql`                                |
| `logs.ts`                      | `bun run logs`                     | Query structured Cloudflare Workers Logs                                |
| `mcp.ts`                       | `bun run mcp:connect`              | Connect MCP clients (Claude Code, etc.)                                 |
| `release.ts`                   | `bun run release`                  | Verify clean `main` + checks + `CHANGELOG.md`, then tag & push          |
| `remy-id.ts`                   | `remy-id` binary                   | Standalone compiled CLI entrypoint                                      |
| `target.ts`                    | (runner)                           | Target & secrets runner for all operator scripts                        |

## Internal subfolders

- **`cli/cloudflare/`** — Cloudflare API, D1, Turnstile, Worker bundling, preflight, and binary build helpers.
- **`cli/setup/`** — Google/Apple/Email/MCP/Turnstile setup & teardown wizards.
- **`cli/lib/`** — Secrets store (`sigillo` + `env`), keychain, instance file, runtime, and terminal helpers.
