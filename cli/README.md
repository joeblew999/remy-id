# `cli/`

Nothing in this folder is generated — every file is TypeScript executed by Bun (and bundled into the standalone `remy-id` binary by `cli/build-cli.ts`).

## Entrypoints you actually run

| File | Script / Command | Purpose |
| --- | --- | --- |
| `admin.ts` + `contract-cli.ts` | `bun run admin` | Auto-generated admin CLI straight from `src/contract/` + Zod v4 schemas |
| `self-host.ts` | `remy-id self-host` | Zero-config Cloudflare provisioning + updates |
| `deploy.ts` | `bun run deploy` | Gate → deploy → auto-sync missing Worker secrets → live smoke |
| `check-live.ts` | `bun run smoke` | Live external smoke test |
| `verify-security.ts` | `bun run verify:security` | Live 19-check security posture audit |
| `setup.ts` | `bun run setup` / `bun run doctor` | Readiness/drift report & provider setup wizards |
| `backup.ts` | `bun run backup` | Export D1 database to timestamped `.sql` |
| `logs.ts` | `bun run logs` | Query structured Cloudflare Workers Logs |
| `release.ts` | `bun run release` | Verify clean `main` + checks + `CHANGELOG.md`, then tag & push |
| `remy-id.ts` | `remy-id` binary | Standalone compiled CLI entrypoint |

## Internal helpers (grouped by job)

- **Target runner & secrets:** `target.ts`, `target-args.ts`, `secret-store.ts`, `secret-manifest.ts`, `sigillo.ts`, `env-store.ts`, `keychain.ts`, `instance-file.ts`, `instance-init.ts`, `runtime.ts`, `_lib.ts`.
- **Cloudflare API & bundling:** `cloudflare-api.ts`, `cloudflare-deploy.ts`, `cloudflare-ids.ts`, `cloudflare-permissions.ts`, `d1.ts`, `environment*.ts`, `preflight*.ts`, `bundle*.ts`, `build-*.ts`, `worker-state.ts`, `turnstile*.ts`, `lock-sender.ts`.
- **Setup wizards & teardown:** `setup-*.ts`, `core-secrets*.ts`, `remove-all.ts`, `email-setup.ts`, `apple-import.ts`, `mcp*.ts`, `register-client.ts`, `app-args.ts`, `staff-emails.ts`, `secrets-restore.ts`, `vault-words.ts`, `docs-text.ts`, `terminal.ts`, `live-config.ts`.
- **Manual/dev proof scripts:** `prove-native.ts`, `prove-exchange.ts`, `fake-providers.ts`, `self-host-selftest.ts`, `upgrade-check.ts`.
