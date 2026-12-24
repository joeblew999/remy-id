# Secrets: Sigillo on our own Cloudflare, in place of NodeWarden

Status: **building** — the Sigillo repo (`joeblew999/secrets`) is written and its deploy is next; left: deploy,
Access in front, the owner's one sign-in, copying the values across, then Remy ID moves from fnox to Sigillo.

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
2. Deploy Sigillo (keychain token from the Shared Cloudflare token), then `bun run status`.
3. Owner, once: turn on Zero Trust (free) and give the token the Access permissions; then `bun run access`.
4. Owner, once: sign in at `https://secrets.ubuntusoftware.net`, create the organization, and a token for each machine
   project (Sigillo makes tokens only on its web page).
5. Copy every value each repo's `fnox.toml` lists from NodeWarden into Sigillo (the last NodeWarden session), never
   printing one.
6. Remy ID: the target runner runs `sigillo run` with the target's environment instead of `fnox -P`; the Setup CLI
   stores and removes through Sigillo's API; AGENTS.md, README and tests follow; the staging cycle proves it.
7. The other repos the same way. NodeWarden is left untouched for 30 days, then retired.

## Decisions

- **Sign-in for Sigillo's web page:** its author's hosted sign-in behind Access for now (no setup). Pointing it at Remy
  ID later needs a hand-registered client and a patched bundle on every update; not worth it yet.
- **fnox:** replaced by `sigillo run` (one tool instead of fnox, `bw` and NodeWarden).
