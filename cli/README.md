# `cli/`

Nothing in this folder is generated — every file is TypeScript executed by Bun (and bundled into the standalone `remy-id` binary by `cli/cloudflare/build-cli.ts`).

Developers and CLI users share the **exact same 5 commands**, each accepting `--target <env>` (`production` or `staging`):

| File                           | Command (`bun run …` / `remy-id …`) | Purpose                                                                                        |
| ------------------------------ | ----------------------------------- | ---------------------------------------------------------------------------------------------- |
| `setup.ts`                     | `setup`                             | Install, configure, check drift (`setup status`), or tear down (`setup --remove-all`) a target |
| `status.ts`                    | `status`                            | Live health + OIDC/JWKS + default-deny security + HTTP headers + Turnstile check (no secrets)  |
| `admin.ts` + `contract-cli.ts` | `admin`                             | Auto-generated admin CLI straight from `src/contract/` + Zod v4 schemas                        |
| `deploy.ts`                    | `deploy`                            | Gate → deploy → auto-sync missing Worker secrets → restore `void.lock.json` → live check       |
| `logs.ts`                      | `logs`                              | Query structured Cloudflare Workers Logs (last 7 days)                                         |

Supporting entrypoints:

- `remy-id.ts` — standalone compiled binary dispatcher
- `target.ts` — target, secrets store, atomic workspace lock, and `void.lock.json` snapshot/restore runner
- `release.ts` — `bun run release` (verify clean `main` + `bun run ci` + `CHANGELOG.md`, then tag & push)

## Internal subfolders

- **`cli/cloudflare/`** — Cloudflare API, D1, Turnstile, Worker bundling, preflight, and binary build helpers.
- **`cli/setup/`** — Google/Apple/Email/MCP/Turnstile setup & teardown wizards.
- **`cli/lib/`** — Secrets store (`sigillo` + `env`), workspace lock, keychain, instance file, runtime, and terminal helpers.
