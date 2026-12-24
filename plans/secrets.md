# Secrets: Sigillo on our own Cloudflare, in place of NodeWarden

Status: **building** — Remy ID runs on Sigillo (2026-12-24): tokens made without the web page, web sign-in off,
every value moved and checked, staging proven from nothing on it; left: Access in front (the token's Access
permissions), the cut-over (our instance's store set to `sigillo`, the fnox-only helpers out), then the other repos
and NodeWarden retired.

NodeWarden makes people unlock a vault, signs everyone out when its API key changes, and breaks when two commands use
it at once. The owner decided (2026-12-24) to replace it with **Sigillo** (github.com/remorses/sigillo, MIT), a
secrets manager that runs on our own Cloudflare account. The earlier design (age-encrypted files read by fnox's
`passage` provider) is replaced by this one.

## What it is

- A Worker and a D1 database on our account at `https://secrets.ubuntusoftware.net`, with a web page, a CLI, an audit
  log and secrets encrypted at rest (AES-256-GCM).
- The owner's shape: a **project per repo** (`remy-id`, `remy-sport`, …), an **environment per collection**
  (`production`, `staging`), and a `shared` project for what several repos use.
- Machines and agents read with a long-lived token per project (optionally limited to some environments): no unlock,
  no session to expire, any number of readers at once, nothing local to corrupt. A token can also write, so the Setup
  CLI stores and removes secrets with no person.
- `sigillo run -p <project> --env <environment> -- <command>` hands the secrets to the command as environment variables
  and blanks their values out of its output, so agents never see them.

## Where it lives: its own tiny repo, not Remy ID

Remy ID is identity only, and Remy ID's own secrets live in Sigillo, so Sigillo must never depend on Remy ID's deploy.
`joeblew999/secrets` holds no Sigillo code, only scripts:

- `bun run deploy`: the pinned `sigillo@0.15.0 self-host --name sigillo --domain secrets.ubuntusoftware.net --yes`, with
  the release bundle checked against its sha256 (without it the Worker would be whatever sigillo.dev calls latest).
  Run it again to update. It checks the result itself: the CLI exits 0 even when it fails.
- `bun run access`: Cloudflare Access in front of the web pages (staff emails, Cloudflare's email code); the API and
  the CLI's device sign-in stay reachable, behind Sigillo's own tokens and sessions. `-- --remove` takes it away.
- `bun run status`, `bun run backup` (a D1 SQL dump), `bun run remove` (backs up, deletes everything, checks nothing is
  left).
- Its Cloudflare token and our encryption key live in the Mac's keychain: a store can't hold the key that builds it.

## Risks and how they are closed

- **The default sign-in** is the author's hosted service (`auth.sigillo.dev`), trusted for every login. Access in front
  of the web pages is the real gate; real secrets go in only after Access is on.
- **The encryption key**: we hand Sigillo our own key on the first deploy and keep it in the keychain, with a copy off
  this Mac. Losing it and the Worker loses every secret.
- **Open until Access**: from the first deploy until `access` runs, anyone with a Google account could sign up. Nothing
  real is stored until then.

## Steps

1. Agent: the repo and its scripts. **Done** (2026-12-24).
2. Deploy Sigillo (keychain token from the Shared Cloudflare token), then `bun run status`. **Live** at
   `https://secrets.ubuntusoftware.net` (v0.15.0).
3. Owner, once: give the token the Access permissions (Zero Trust is already on); then `bun run access`. Until then
   web sign-in is off (below), so the only way in is a token.
4. Tokens without the web page: `bun run bootstrap` (secrets repo) writes the rows Sigillo's own code writes, through
   Cloudflare's D1 API: a machine user that can't sign in, organization `Remy`, projects `remy-id` (production,
   staging) and `shared` (production), one token per project straight into the keychain, each proven against
   Sigillo's API. And web sign-in off: our deploy hands Sigillo the pinned release with `PROVIDER_URL` pointed at an
   address that can never resolve, so nobody signs in through its author's service. **Done** (2026-12-24).
5. Copy every value each repo's `fnox.toml` lists from NodeWarden into Sigillo (the last NodeWarden session), never
   printing one. Remy ID's: `bun run secrets:move` (step 6). **Done** for production and staging (2026-12-24), every
   value the same in both.
6. Remy ID: the target runner reads Sigillo instead of `fnox -P` when the keychain holds its tokens; the Setup CLI
   stores and removes through Sigillo's API; AGENTS.md, README and tests follow. **Built on fakes** (2026-12-24;
   _Remy ID on Sigillo_ below). Left, in order:
   - [x] Projects, environments and tokens (`bun run bootstrap`, step 4).
   - [x] `bun run secrets:move` for staging and production: the same in both.
   - [x] The staging cycle on Sigillo: remove-all (values kept in the keychain), nothing left, the walk from nothing
         writing to Sigillo, smoke passed (2026-12-24).
   - [ ] Cut-over: our instance file's store changes from `fnox` to `sigillo` (`"secrets": {"store": "sigillo"}`),
         not code paths: stores have kinds now (env, fnox, sigillo; plans/product.md stage 3), and the staff screens
         already say "the secrets store" and name the instance's (`RemyIdSite.secretsStore`). The Claude Code connect
         command (`mcpClaudeCodeCommand`) follows the store: `fnox -P … exec --` only on a fnox instance, so on
         Sigillo the person sets MCP_CLIENT_SECRET from the store first. Then the names move from `fnox.toml` into
         Remy ID's own list, and what only the move needed (`secrets:move`, the `--fnox` runner option) goes; the
         fnox kind and its helpers stay while anyone uses it. `register:client` copies to other apps' NodeWarden
         folders only when asked (`--target-folder`) and moves with step 7.
7. The other repos the same way. NodeWarden is left untouched for 30 days, then retired.

## Remy ID on Sigillo

- **The switch** is the keychain: with both tokens there (service `sigillo-token`, accounts `remy-id` and `shared`) the
  target runner (`cli/target.ts`) downloads the target's environment of `remy-id` and `shared/production` over Sigillo's
  REST API, hands the command exactly the names `fnox.toml` lists for the target (each from its place, plus
  `fnox.toml`'s own defaults such as `REMY_ID_TARGET` and staging's `TEST_SIGN_IN`), stops naming any required one
  that is missing and warns, as fnox does, about the optional ones. Without the tokens it runs `fnox -P <profile>
  exec` exactly as before; with only one it says which is missing and reads fnox. It sets `REMY_ID_VAULT`
  (`sigillo` or `nodewarden`), so the Setup CLI writes where the values came from (`cli/_lib.ts`), and its output
  names that vault (`cli/vault-words.ts`).
- **Store** sets the secret in the target's environment. **Remove** reads the value, keeps it in the keychain
  (service `sigillo-removed`, account `<project>/<environment>/<NAME>`, base64), deletes it in Sigillo and checks it is
  gone. **Restore**: `bun run secrets:restore [-- NAME …]` puts kept values back (never over a different value Sigillo
  holds now), then the item's `-- --sync` puts them on the Worker; `--keep-vault` works as before.
- **What Sigillo keeps on delete** (its source at tag `sigillo@0.15.0`): secrets are an append-only event log
  (`secret_event`, "NEVER update or delete rows"); `DELETE …/secrets/{NAME}` only appends a `delete` event, so every
  old value stays in its database, and a signed-in person can reveal old values on the project's event log page. No
  token route reads an old value back (the API answers only current values), so a machine can't restore from Sigillo
  itself: hence the keychain copy. Deleting an environment or project deletes its log with it.
- **The move**: `bun run secrets:move [-- --check] [-- --overwrite]` runs under fnox (the runner's `--fnox`), copies
  what Sigillo lacks, keeps and reports a value Sigillo holds differently (it may be the newer one; `--overwrite`
  replaces it), then compares names and value hashes and exits 1 on any difference. Never prints a value.
- **REST, not `sigillo run`**: nothing to install or pin on each Mac, one run merges two projects (`sigillo run` reads
  one project and environment), and `fnox.toml`'s list and its missing-value rules stay the one contract until the
  cut-over. What `sigillo run` would add is blanking secret values out of a command's output; Remy ID's CLIs never
  print values, so that stays a possible later step, not a reason now.

## Decisions

- **Sign-in for Sigillo's web page:** its author's hosted sign-in behind Access for now (no setup). Pointing it at Remy
  ID later needs a hand-registered client and a patched bundle on every update; not worth it yet.
- **fnox:** replaced by Sigillo (one store instead of fnox, `bw` and NodeWarden); Remy ID reads it over its REST API
  rather than with `sigillo run` (above).
