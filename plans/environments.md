# Environments: one target mechanism, names by convention, from nothing and back

Status: **done** — proven for real on staging (2026-12-24): remove-all left nothing, the walk rebuilt it from
nothing and smoke passed; nothing left.

## What it is

- **One way to pick a target.** Every script that reaches a target goes through the target runner (`cli/target.ts`):
  `bun run <script> -- --target staging`, production when absent. It runs the command under the target's fnox profile,
  always named, and drops `REMY_ID_TARGET`, `FNOX_PROFILE` and every fnox-managed value the shell had. The staging-only
  scripts (`deploy:staging`, `smoke:staging`, `staging`, `staging:secrets`) and `logs --worker` are gone.
- **Names by convention.** `deriveTarget(name)` in `src/lib/deploy-targets.ts` gives every fact: Worker, address, D1,
  KV, queues, dataset, sender, vault folder, fnox profile, rate-limit offset (1000 × position). Production's derived
  names equal the live ones (checked against `void.lock.json` and Cloudflare on 2026-12-24; staging's too).
- **Ids looked up by name.** The deploy (`cli/deploy.ts`) looks the target's D1 and KV up by name on Cloudflare,
  creates them for a new environment (a protected one only from nothing), records the ids in the instance state
  (`instance-state/<service>.<domain>.json`, out of `src/` since plans/product.md stage 2) and only
  then runs `void deploy`. Why a recorded file and not only the lookup: Void keeps an id it recorded in
  `void.lock.json` unless `void.config.ts` names one, and the lock holds whichever target ran last, so every command
  (the gate's build too, offline) must name the active target's ids or one target could carry the other's D1 id.
  A protected environment's deploy (production) stops when its D1 resolves to another id, or is missing while its
  ids are recorded or its Worker exists.
- **From nothing.** `bun run setup -- --target <name>` walks vault → core secrets in the vault → email sending subdomain → first
  deploy → core secrets on the Worker → Turnstile → Google → Apple → MCP → smoke (`cli/setup-walk.ts`).
- **Back to nothing.** `bun run setup -- --remove-all` runs every item's own remove in the walk's reverse order
  (`cli/environment-plan.ts`, `cli/remove-all.ts`), then the nothing-left check. Refuses a protected environment
  (production) with no override.
  Worker secrets go with `void secret delete`, the domain with `void domain delete`; the Worker, queues, KV, D1 and
  email sending subdomain through Cloudflare's API, each checked to be the target's by exact name (and recorded id).

## Proven on staging (2026-12-24)

Remove-all, then the walk, then smoke, for real. The real run found what the fakes could not, each now fixed and tested:

- Cloudflare answers some lists with `"errors": null`: read as no errors (`cli/cloudflare-api.ts`).
- A Worker that consumes a queue can't be deleted, and a queue a Worker binds can't either: consumers off, then the
  Worker, then the queues.
- Deleting the email sending subdomain leaves `_dmarc.<address>`, and `void email setup` refuses while it is there: the
  remove deletes it and the nothing-left check looks for it.
- `void email setup` writes the sender into `void.lock.json` alone, and every build ships the lock's sender: the target
  runner and the gate set it to the running target's (`cli/lock-sender.ts`, `cli/email-setup.ts`).

Google and Apple stay optional setup items (`bun run setup google -- --target staging`; Apple waits on the
organisation's Apple Developer account, [mobile-sign-in.md](mobile-sign-in.md)).
