# Operating Remy ID

For the people who build and run Remy ID from this repository: its live addresses, commands, setup, staging and
upgrades. Developers adding sign-in to an app, and anyone running their own Remy ID, start at the
[README](../README.md) and the `/docs` pages instead (their source is in `src/pages/docs/`).

Minimal shared **OpenID Connect / OAuth 2.1 identity provider** for Remy apps, built on **Cloudflare Workers + [Void](https://void.cloud)** with **Better Auth** (`@better-auth/oauth-provider` + `jwt()` + `emailOTP()`).

**Identity only:** answers _who is this person?_ (`sub`, `email`, `email_verified`, `name`). Every app keeps its own permissions (`remy-sport` keeps its rules and roles; `remy-workforce` keeps `ADMIN` / `CITY_LEAD` / `SCOUT` / `ADS_MANAGER`).

## Live Addresses

| Environment  | Address                                       |
| ------------ | --------------------------------------------- |
| Production   | `https://remy-id.ubuntusoftware.net`          |
| Workers URL  | `https://remy-id.gedw99.workers.dev`          |
| OIDC Issuer  | `https://remy-id.ubuntusoftware.net/api/auth` |
| MCP          | `https://remy-id.ubuntusoftware.net/api/mcp`  |
| Email sender | `remy-id@remy-id.ubuntusoftware.net`          |
| Staging      | `https://remy-id-staging.ubuntusoftware.net`  |

## One Architecture: the oRPC Contract

Every capability is a procedure in the oRPC contract (`src/contract/`), implemented once in `src/app/` and
listed in `src/lib/admin-catalog.ts`. The Web pages (`/admin/*`, `/account`), the CLI (`bun run admin`,
`bun run setup`, `bun run doctor`) and MCP (`/api/mcp`, tools generated from the contract) all call the
same procedure, so they can't drift; `tests/admin-alignment.test.ts` and `tests/unity.test.ts` fail if they do. Each
procedure has one access rule, a scope from `src/lib/scopes.ts` or anyone: a browser session holds `account:*`, staff
and the signed CLI hold the admin scopes, and an MCP token holds the scopes it was granted. Only protocol endpoints live
outside it: OAuth/OIDC and sign-in under `/api/auth`, `/.well-known/*`, `/health`. One old REST path,
`POST /api/clients` (other apps' setup scripts call it), still answers from the contract; the others are gone. See [`AGENTS.md`](../AGENTS.md) (_Adding a
procedure_).

## Commands

**The `remy-id` command** carries the operator commands without a checkout, Bun or Node: one binary per OS on every
GitHub release (`mise use github:joeblew999/remy-id`, or download `remy-id-<os>-<cpu>` and check it against
`SHA256SUMS`). `remy-id self-host`, `setup`, `doctor`, `admin`, `smoke`, `logs`, `deploy`, `backup`, `remove` and
`mcp` are the `bun run` scripts of the same name (`remy-id mcp connect` is `bun run mcp:connect`), through the same target runner: `remy-id doctor --target staging` is
`bun run doctor -- --target staging`. Each takes `--help` and `--version`. Inside a checkout (or with
`REMY_ID_CHECKOUT`) the Worker's steps run Void from source as always (`bun run deploy` is unchanged: the gate, then
`void deploy`); outside one they go straight through Cloudflare's API with the release's Worker bundle
([Self-host from a release](#self-host-from-a-release)). `bun run build:cli` builds the binaries into `build/cli/`
(`-- --only host` for this machine) and `bun run build:bundle` the bundle into `build/bundle/`. A `vX.Y.Z` tag (the
owner's) makes a release: `.github/workflows/release.yml` checks the tag against `package.json`'s `version`, runs the
gate and publishes the binaries, the bundle (`remy-id-worker.json.gz` and its `.sha256`), `SHA256SUMS` and the tag's
[CHANGELOG.md](../CHANGELOG.md) section. Versions and upgrade notes: [CHANGELOG.md](../CHANGELOG.md).

**The instance file.** The binary is built from our checkout, so it never runs as the instance compiled into it: it
reads the operator's `remy-id.instance.json` at run time, from `--instance <path>`, else `REMY_ID_INSTANCE`, else the
current folder or the nearest folder above it with one, else the checkout it runs in. To write a starter file, run
`remy-id init --domain example.com` (also `--service`, `--environments production,staging`, `--protected`, `--zone`,
`--store env|fnox|sigillo`, `--secrets-origin`, `--workers-dev`, `--privacy-url`, `--sender-name`, `--out`,
`--force`; in a terminal it asks instead); it is checked with the same schema every command checks it with. From a
checkout (`bun run …`) the instance is always that checkout's file, the one `void.config.ts` reads, and naming another
is refused. The instance state (`instance-state/`) and the env store's `.remy-id/` live beside the file found.

Three command-line tools, called the same everywhere:

- **Setup CLI**: `bun run setup <item>` (and `bun run doctor`) sets Remy ID up and takes each item down again (secrets,
  Turnstile, Google, Apple, MCP, Cloudflare Access, email codes, apps). Also called the setup wizard. With no
  terminal, a question no flag answered stops the run at once and names the flag (`--with`, `--without`, `--yes`, …).
- **Admin CLI**: `bun run admin <area> <action>`, day-to-day staff work on clients, users, staff, audit and keys, as
  the person signed in with `bun run admin login` (below), else signed with `BETTER_AUTH_SECRET`.
- **Void CLI**: `void …`, Void's own tool for deploys, the database, email and Worker secrets; the scripts below call it.

Both Remy ID CLIs call the oRPC contract, like the Web pages and MCP. Every other `bun run` command is a script.

| Command                            | What it does                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise install && bun install`      | Install toolchain and dependencies (`void prepare`)                                                                                                                                                                                                                                                                                                  |
| `bun run dev`                      | Local dev server (through the target runner); email codes in the Void inbox                                                                                                                                                                                                                                                                          |
| `bun run db:seed`                  | `void db seed`: **reset** local D1, re-apply migrations, load sample data (`src/db/seed.ts`); restart `dev` after                                                                                                                                                                                                                                    |
| `bun run check`                    | Format + lint + typecheck (`src`, `cli`, `tests`) + tests — run before every deploy                                                                                                                                                                                                                                                                  |
| `bun run deploy`                   | D1/KV ids by name → `check` → migrations → deploy to Cloudflare → `smoke` (`-- --target staging` first: prove it there)                                                                                                                                                                                                                              |
| `bun run preflight`                | Before the walk, changing nothing: the Cloudflare token reaches every API the walk uses (one read each), the zone is active, Email Sending available; names each missing permission with a pre-filled token link; `--with access`, `--json`; exits 0 ready, 1 not                                                                                    |
| `bun run setup -- --target <name>` | The walk: the target from nothing to fully set up (secrets store and preflight → email → deploy → secrets → Turnstile → Google → Apple → MCP → command-line client → Access → try-it page client → alert webhook → smoke); bare `setup` prints help; `--show-secret`, `--skip-preflight`                                                             |
| `bun run setup -- --remove-all`    | Every item's remove, newest first, then a nothing-left check (refuses production; `--keep-data`, `--yes`); backs D1 up first unless `--no-backup`. Also `bun run remove`                                                                                                                                                                             |
| `bun run self-host`                | The walk with a release bundle through Cloudflare's API (what `remy-id self-host` runs outside a checkout); `-- --bundle <file>`, `--from <version>`, `--until <step>`                                                                                                                                                                               |
| `bun run backup`                   | Export the target's D1 to `.remy-id/backups/<db>-<time>.sql` (0600) through D1's export API; `-- --out <folder>`                                                                                                                                                                                                                                     |
| `bun run build:bundle`             | The release's target-neutral Worker bundle into `build/bundle/` (a scratch build with a placeholder instance)                                                                                                                                                                                                                                        |
| `bun run fake:cloudflare`          | A fake Cloudflare API on `127.0.0.1:8788` (real SQL for D1), for proving self-host without an account (`REMY_ID_CLOUDFLARE_API`, tests only)                                                                                                                                                                                                         |
| `bun run self-host:selftest`       | A stranger's whole lifecycle with the compiled binary from an empty folder, no Bun on PATH: init, self-host, update, a later release, a refused floor skip, backup, remove, nothing left. Fake Cloudflare by default (and in CI); `-- --real --target staging` as a throwaway `selfhost-check` instance on our account, removed at the end; `--keep` |
| `bun run void <args>`              | Any `void` command on the target, with its secrets: `secret list`, `project logs`, `db execute --remote …`                                                                                                                                                                                                                                           |
| `bun run smoke`                    | Live checks: health and `/health?deep=1`, OIDC, sign-in config, pages, closed doors (ID-token sign-in, account endpoints), MCP lock-down                                                                                                                                                                                                             |
| `bun run doctor`                   | Setup checklist: the secrets store vs the Worker, live probes (Google, Turnstile, MCP), next action                                                                                                                                                                                                                                                  |
| `bun run setup <item>`             | Set up one item: `secrets`, `turnstile`, `google`, `apple`, `mcp`, `cli`, `access`, `email-otp`, `docs-try`, `alerts` (`-- --wizard`, `-- --sync`)                                                                                                                                                                                                   |
| `bun run setup <item> -- --remove` | Remove that item completely (Worker, the secrets store, provider side); `--keep-vault`, `--keep-provider`, `--yes`                                                                                                                                                                                                                                   |
| `bun run setup:selftest`           | Remove and set up again every ready item (`-- --live`, `--include-core-secrets`, `--json`); `-- --from-nothing`: the whole cycle                                                                                                                                                                                                                     |
| `bun run admin <area> <action>`    | Admin CLI over the contract: `clients`, `users` (incl. `staff list`, `staff add <email>`, `staff remove <email> --yes`), `audit` (incl. `audit health`), `keys` (incl. `keys revoke <id> --yes`); lists take `--limit`, `--cursor`, `--all`                                                                                                          |
| `bun run admin login`              | Sign in to the admin CLI as yourself in the browser (`--no-browser` prints the address; `whoami`, `logout`); kept in `.remy-id/<target>.sign-in.json` (0600)                                                                                                                                                                                         |
| `bun run mcp:connect`              | Print an MCP client's add command for the target (Claude Code's, and the facts for any other), or run it with `--apply` (`--replace`, `--name`, `--scope`); needs nothing from the secrets store                                                                                                                                                     |
| `bun run register:client`          | Register or re-sync an OAuth client for a downstream Remy app: the secret printed once in a terminal, or `--json`, or `--out <file>` (0600); `--target-folder`/`--target-dir` copy it to our vault or the app's Worker only when asked                                                                                                               |
| `bun run secrets:move`             | Copy the target's secrets from NodeWarden into Sigillo, then compare the two by name and value hash (`-- --check` only compares)                                                                                                                                                                                                                     |
| `bun run secrets:restore`          | Put values a remove took away back into the secrets store: from `.remy-id/<target>.removed.env` (env) or this Mac's keychain (Sigillo); `-- NAME …`, none: every kept one. Binary: `remy-id setup restore-secrets`                                                                                                                                   |
| `bun run setup app <action>`       | A Remy app: `add`, `check`, `update`, `remove`, `list` (its clients, bundle ids, the token-exchange grant)                                                                                                                                                                                                                                           |
| `bun run prove:exchange`           | Local proof of the token exchange (fake Apple via `bun run fake:providers`): sign-in, refusals, removal                                                                                                                                                                                                                                              |
| `bun run email:status`             | Check Cloudflare Email Sending status                                                                                                                                                                                                                                                                                                                |
| `bun run email:setup`              | Onboard the sender's domain for Cloudflare Email Sending (shows the DNS changes and asks first)                                                                                                                                                                                                                                                      |
| `bun run logs`                     | Remy ID's own log lines from Cloudflare (`--since 6h`, `--event 'auth.*'`, `--outcome`)                                                                                                                                                                                                                                                              |
| `bun run logs:tail`                | Live tail of the production Worker (`void project logs`)                                                                                                                                                                                                                                                                                             |
| `bun run client:check`             | The shared app-side client (`clients/`): Rust fmt, clippy, tests, and the TypeScript tests                                                                                                                                                                                                                                                           |
| `bun run scale:seed` / `measure`   | Fill a local D1 with 1M users and time the hot queries (`scale:indexes`, `scale:clean` removes it)                                                                                                                                                                                                                                                   |

## Setup

`bun run doctor` shows what is ready and the next step; `bun run setup <item>` walks through it (browser steps open in
`REMY_ID_BROWSER`, Chrome by default via `mise.toml`), stores secrets in the target's secrets store, syncs them to the
Worker, and verifies with a live probe. The same checklist, with the same remove and restore actions, is at
`/admin/setup` and in the MCP tools `setup_status`, `setup_remove`, `setup_restore`; the Worker can't see which store a
CLI run used, so those screens say "the secrets store" and name the one the instance file names.

Questions are asked in the terminal on macOS, Linux and Windows alike: what is typed for a secret is hidden where the
terminal can hide it, links open with the system's own opener (`REMY_ID_BROWSER=none` only prints them), and a copy
to the clipboard is offered only on macOS. With no terminal, a question no flag answered stops the run and names the
flag.

**The secrets store** holds what Cloudflare can't give back (the Worker's secrets are write-only) and carries values
from one setup step to the next. The instance file names its kind (`"secrets": {"store": "env"}`, the default), and
`REMY_ID_VAULT=env|fnox|sigillo` picks another for one run:

- **env**, for anyone running their own Remy ID: nothing to install. The target's values come from the shell's
  environment, over `.remy-id/<target>.env` beside the instance file (0600, in a 0700 folder with a `.gitignore` of
  `*`); a value in the shell wins, and a different one in the file is named in a warning. What the Setup CLI makes
  or is given is written to that file. A value a remove takes away moves to `.remy-id/<target>.removed.env` until
  `bun run secrets:restore` (`remy-id setup restore-secrets`) puts it back. The one value to keep safe is
  `BETTER_AUTH_SECRET`: the walk says so and where it is, and `--show-secret` shows it once, only in a terminal. It
  needs `CLOUDFLARE_API_TOKEN`, or else uses the token of a `wrangler login` (or `cf auth login`) on this computer
  (`cli/cloudflare-login.ts`: the CLI's own file under the XDG config folder or `~/.wrangler`, renewed with its
  refresh token when it has expired and written back in the CLI's form; a login kept in the keychain is named, not
  read; the runner says which login, and hands `REMY_ID_CLOUDFLARE_LOGIN` to the command). With neither, it stops
  with a link to Cloudflare's token form filled in with what the walk needs. The account is `CLOUDFLARE_ACCOUNT_ID`
  when set, else the one that token can use (asked of Cloudflare), or `--account <id>` when it can use several.
- **fnox**, ours: NodeWarden through fnox profiles (`Projects/remy-id`, `Projects/remy-id-staging`, `Shared`), or
  Sigillo (`remy-id/<target>`) automatically once its tokens are in this Mac's keychain
  ([plans/secrets.md](../plans/secrets.md)). Removed items go to NodeWarden's Trash, or from Sigillo into the
  keychain until `bun run secrets:restore`.
- **sigillo**: Sigillo only, its tokens in the keychain.

**Preflight:** `bun run preflight -- --target <name>` (`remy-id preflight`, `cli/preflight.ts`) checks the
Cloudflare token before the walk changes anything, with one harmless read per permission the walk needs
(`cli/cloudflare-permissions.ts`): the token (`/user/tokens/verify`, else `/accounts/{id}/tokens/verify` for an
account token; a login's OAuth token has no verify endpoint and is checked by the reads), the account, Workers scripts,
KV, D1, Queues, Turnstile, the zone (on this account and active), its DNS, Workers routes and Email Sending (not
entitled: Workers Paid), and Access's three with `--with access`. A refusal (HTTP 403, code 10000) names the
permission, and the report links to Cloudflare's token template form for an account-owned token with every
permission the walk needs (Turnstile has no template key: added by hand). `--json` for scripts; exit 0 ready, 1 not.
The walk runs it in step 1 and self-host before it downloads the bundle; `--skip-preflight` skips it. A read proves
the API answers the token, not that it may write: a token given Read where the walk writes fails at that step.

**Turnstile:** `bun run setup turnstile` reads the target's widget (named after its Worker) back from Cloudflare with
its secret (`GET /accounts/{id}/challenges/widgets/{sitekey}`; `cli/turnstile-widget.ts`), or creates it, and puts the
keys on the Worker; they are not kept in the secrets store. A pair an earlier setup stored is tolerated: its site key
finds a widget set up by hand under another name, and the pair is used only when Cloudflare can't be asked. The
doctor compares the widget with the Worker's secret names and probes the live site key and secret; a remove deletes
the widget, the Worker secrets and any stored pair.

**MCP connector:** `bun run setup mcp` registers `remy-id-mcp` (staff only, with a consent screen) for the default
scopes `setup:read setup:write setup:remove clients:read apps:read users:read audit:read keys:read`;
`-- --grant clients:delete` or `-- --grant apps:remove` adds an opt-in one, `-- --revoke <scope>` removes one. A revoke works at once; after a grant, reconnect the connector.
The connector sees only the tools its token's scopes unlock. It is a public client (PKCE, no secret), so connecting
needs nothing from the secrets store: `bun run mcp:connect -- --target <name>` prints Claude Code's
`claude mcp add --transport http --client-id remy-id-mcp --callback-port 33418 <worker> <url>/api/mcp` and what any
other client needs, and `-- --apply` runs it. Its redirect URIs are claude.ai's and Claude Code's callbacks
(`http://localhost:33418/callback`, `http://127.0.0.1:33418/callback`). A connector an older setup registered with a
secret shows as needing a new setup: `bun run setup mcp` registers it again as a public client (connected clients
sign in again) and removes the old `MCP_CLIENT_ID` and `MCP_CLIENT_SECRET` from the secrets store.

**Staff:** `ADMIN_EMAILS` is the bootstrap list: always staff, never removable from a screen, changed only with
`bun run setup secrets -- --admin <emails>`. Staff add and remove other staff by email in `/admin/users`, with
`bun run admin staff add|remove`, or through the contract (`users.staff.*`; MCP may only read the list), each change
audited. A removed person loses staff on their very next request (the check reads the D1 primary). Cloudflare Access
keeps its own copy of the list and the Worker can't change it: after staff change, run `bun run setup access` (the
admin area and the CLI say so while Access is on); `bun run doctor` reports the difference until then. Someone
removed but still in Access's list is refused by Remy ID's own check.

**Command-line sign-in:** `bun run setup cli` registers the target's command-line client `<worker>-cli` (public,
staff only, `http://127.0.0.1/callback` on any port, PKCE). `bun run admin login` then signs a person in through
Remy ID's own OpenID Connect, in the browser, and the CLIs act as that person: their own staff scopes, named in the
audit log. The tokens stay in `.remy-id/<target>.sign-in.json` beside the instance file (0600) and are refreshed;
`bun run admin logout` revokes and forgets them. Without a sign-in, the CLIs sign each request with
`BETTER_AUTH_SECRET` from the secrets store and act as the first `ADMIN_EMAILS` entry: that path stays for automation
(the walk and setup steps before the client exists, CI, setup scripts). `-- --remove` deletes the client with its
tokens (everyone signed in with `bun run admin login` is signed out) and this computer's sign-in file.

**Cloudflare Access:** `bun run setup access` puts Cloudflare Access in front of `/admin` and the staff procedures
(plans/admin-access.md): staff prove their email with Cloudflare's one-time PIN before Remy ID's own sign-in, and the
CLIs send the target's service token (`CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` in the secrets store). It needs Zero
Trust on the Cloudflare account and the Access permissions on the Shared token; it says which dashboard step is missing.
Until it is set up the Worker's Access check is off. `-- --remove` takes it all away again, from the terminal only.

**Alert webhook (optional):** `bun run setup alerts -- --webhook <url>` sends the health job's alerts to a webhook
too, beside the staff email: Slack or Teams through a small relay, a pager, a monitoring service. It makes a signing
secret, keeps `ALERT_WEBHOOK_URL` and `ALERT_WEBHOOK_SECRET` in the secrets store, puts them on the Worker, and sends a
signed test alert (`-- --test` sends another; `-- --no-test` skips it). A new secret is shown once, in a terminal
only, for the receiver's settings (`--show-secret` shows the stored one again). `-- --wizard` makes a new secret;
`-- --remove` takes both away (email only again), from the terminal; the walk asks for it as an optional step
(`--with alerts --webhook <url>`). The URL must be https (http only on localhost, for a receiver on your own
machine).

Each alert is one `POST` of JSON, with the same facts as the staff email and no addresses, secrets or ids:

```json
{
  "type": "health.alert",
  "id": "4b0c…",
  "service": "remy-id",
  "site": "https://remy-id.ubuntusoftware.net",
  "version": "0.1.0",
  "at": "2026-12-25T08:00:00.000Z",
  "windowMinutes": 15,
  "checks": [
    {
      "id": "sign_in_failures",
      "label": "Sign-in failure share",
      "value": 75,
      "unit": "percent",
      "threshold": 50,
      "detail": "30 of 40 sign-ins failed (75%)",
      "advice": "…"
    }
  ]
}
```

`type` is `test` for the setup item's test (with no checks). Headers: `X-Remy-ID-Event` (the type),
`X-Remy-ID-Delivery` (the `id`, the same on every attempt, so a receiver can drop a repeat) and
`X-Remy-ID-Signature: t=<unix seconds>,v1=<hex>`, where `v1` is HMAC-SHA256 with the signing secret over
`<t>.<raw body>`. A receiver computes the same HMAC over the body it received, compares it in constant time, and
refuses a `t` more than 5 minutes from its own clock. Any 2xx within 10 seconds is accepted; anything else (no answer,
a redirect, an error) is retried on the `notices` queue after 1, 5 and 15 minutes and an hour, each attempt signed
afresh. The last failure is audited as `health.alert_webhook_failed` (naming only the receiver's host), and each
`health.alert` row says how the email and the webhook went. Removing the webhook drops the retries still waiting.

**Google:** `bun run setup google -- --wizard` guides the Google Cloud console (dedicated `remy-id` project, Web
application client, origins and redirect URIs for both addresses above), imports the downloaded client JSON (then moves
it to the Trash), and checks with Google that the redirect URI and the client secret are accepted.

## Self-host from a release

What `remy-id self-host` does for an operator without a checkout (plans/product.md stage 5), and how it stays the
same Worker a checkout's `void deploy` makes:

- **The bundle** (`cli/bundle.ts`, built by `cli/build-bundle.ts`): a gzipped JSON document with the Worker's modules
  and static assets (each with Cloudflare's asset hash), the D1 migrations, and what Cloudflare must be told (the
  bindings, compatibility date and flags, crons, queue consumers, observability, the assets' routing). It is built
  from a copy of the sources with a placeholder instance (`example.invalid`, environment `release`) in place of
  `remy-id.instance.json`, and every value of that target is swapped for a placeholder (`{{worker}}`, `{{d1.id}}`,
  `{{queue:notices}}`, `{{ratelimit:1001}}`, …); the build stops if one is left. The Worker reads the operator's
  instance at run time from the `REMY_ID_INSTANCE_JSON` var (`src/lib/worker-site.ts`), so one bundle serves every
  operator; a checkout's Worker has no such var and uses the instance compiled in.
- **The deploy** (`cli/bundle-deploy.ts`, each Cloudflare call in `cli/cloudflare-deploy.ts`, call for call with
  Void's executor): the D1 and KV ids by name (created for a new environment), the update plan, the pending
  migrations recorded in `d1_migrations` exactly as Void records them, read replication, the queues, the assets upload
  session, one multipart script upload (secrets kept with `keep_bindings`; a new Worker gets the store's
  `BETTER_AUTH_SECRET` and `ADMIN_EMAILS` in that first upload), workers.dev, the custom domain, the crons, the
  consumers, then the release recorded in `runtime_setting` (`installed_release`). Smoke follows.
- **Updates** run only pending migrations and never touch the secrets or the data. A contract migration (a drop or
  rename) carries `-- remy-id:upgrade-from <version>`, the oldest release that no longer reads what it drops
  (`tests/migrations.test.ts` requires it); the bundle carries the highest one, and self-host refuses to skip past it
  and names the release to install first. A database a checkout deployed records no release: `--from <version>` says
  which it runs. A database with migrations the bundle doesn't know runs a newer release, and a recorded newer release
  is never replaced by an older one.
- **The rest of the walk** outside a checkout: Email Sending onboarding through the zone's API (asked, or
  `--onboard-email`), Worker secrets put and deleted through the API, `void db execute --remote` replaced by D1's
  query API, and remove-all's `void secret`/`void domain` calls by the same API.
- **Proving it without an account:** `bun run fake:cloudflare -- --port 8799`, then the binary with
  `REMY_ID_CLOUDFLARE_API=http://127.0.0.1:8799/client/v4 CLOUDFLARE_API_TOKEN=fake-token` (`/__fake/calls` and
  `/__fake/state` show what it did). `tests/cloudflare-deploy.test.ts` runs every call against the same fake.

### Backups and restore

`bun run backup -- --target <name>` (`remy-id backup`) exports D1 through its export API (D1 holds other queries
meanwhile) into `.remy-id/backups/<db>-<YYYYMMDDTHHMMSSZ>.sql`, 0600. Remove-all on an unprotected environment backs up
first and removes nothing when the backup fails (`--no-backup` skips it; `--keep-data` needs none).

- **Time Travel** (any minute of the last 30 days, no file needed):
  `GET /accounts/{account}/d1/database/{id}/time_travel/bookmark?timestamp=<RFC 3339>`, then
  `POST /accounts/{account}/d1/database/{id}/time_travel/restore?bookmark=<bookmark>` (or `?timestamp=`). It replaces
  the database in place and answers with the bookmark from just before, so a restore can be undone the same way.
  Wrangler's `d1 time-travel info|restore` does the same. The id is in `instance-state/`.
- **From a backup file** (it holds the schema and `d1_migrations` as well as the rows): into an empty database of the
  target's name, `npx wrangler d1 create <db>`, then `npx wrangler d1 execute <db> --remote --file <backup>.sql`, then
  `bun run deploy` (or `remy-id self-host`), which finds the database by name and runs only what is pending. Over a
  database that still exists, use Time Travel, or remove the environment first.

## Staging

A second Remy ID to prove changes on before production: Worker `remy-id-staging`, its own D1, KV, queues, rate-limit
namespaces, Analytics Engine dataset, sending subdomain, secrets (NodeWarden `Projects/remy-id-staging`, or Sigillo
`remy-id/staging`) and provider
pieces, test sign-in on. Every name follows from "staging" (AGENTS.md, _the naming convention_), and every script takes
`-- --target staging` (AGENTS.md, _Staging: deploy there first_).

```sh
bun run setup -- --target staging            # from nothing to fully set up; pauses only where you must act
bun run deploy -- --target staging           # every change, before bun run deploy
bun run doctor -- --target staging           # where it stands
bun run setup -- --remove-all --target staging   # take it all down again (never production)
bun run setup:selftest -- --from-nothing --target staging   # remove-all, then set up from nothing, then smoke
```

Then sign in at `https://remy-id-staging.ubuntusoftware.net/sign-in` with an `ADMIN_EMAILS` address. Another
environment is a name in the instance file's `environments` plus, with ours, its fnox profile in `fnox.toml`.

## For Remy Apps

What other apps use, and where its code is, is in [`AGENTS.md`](../AGENTS.md) (_What other apps use_): sign-in (OpenID
Connect), app registration (`POST /api/clients`, `bun run setup app`), token checking and notices to apps. Apps sign in
through the shared client in [`clients/`](../clients/README.md). An app's API checks access tokens itself: a client that
asks for `resource=api://<app id>` gets a 15-minute JWT access token (`typ: at+jwt`, EdDSA, keys at `/api/auth/jwks`),
which `AccessTokenVerifier` (Rust) or `createAccessTokenVerifier` (`tauri-plugin-remy-id-api/verify`) checks without
calling Remy ID. Without `resource` the access token stays opaque. Refresh tokens stay opaque and revocable.

## Built for a Million Users

- **Database:** D1 with read replicas; pages and security reads (disabled users, staff, grants, revocations) read the
  primary, `/api/rpc` carries the D1 bookmark. Every hot query uses an index; tables change only by expand/contract
  (`tests/migrations.test.ts`). Lists page by key (`cursor`, up to 200 a page) on the Web, the CLI and MCP alike.
- **Rate limits:** Cloudflare rate-limit bindings per IP, per email address and per OAuth client
  (`src/lib/auth-rate-limits.ts`); each sign-in code also allows only 3 tries. A code for a new address
  (`account.email.change.start`) counts against the same per-address and per-IP limits as a sign-in code.
  `/health?deep=1` has its own, 10 a minute per IP (`HEALTH_DEEP_LIMITER`, namespace 1008, staging 2008).
- **Passkeys:** Better Auth's `passkey` table (`userId` and `credentialID` indexed), at most 20 per person
  (`src/lib/passkeys.ts`); the relying party is the address the request reached (`src/lib/passkey-site.ts`), so a
  passkey made on staging or a local dev server never works on production.
- **Queues:** retries of the emails a person gets, sign-in codes and security emails (`sign-in-codes`), notices
  to apps (`notices`), Apple revokes (`provider-revocations`), each retried on its own (`src/queues/`).
- **Jobs** (`src/crons/`): `cleanup` (03:17 UTC: expired sessions, tokens and codes; audit rows after 30 days),
  `security-events` (every 5 min: re-sends lost notices), `health` (every 5 min: emails staff, and the alert webhook
  when set up, when sign-ins, code emails or notices go wrong, at most once an hour per check;
  `bun run admin audit health`), `signing-keys` (hourly:
  rotates the signing key every 90 days, publishing the next one 48 hours ahead).
- **From outside:** `GET /health` says the Worker answers and which release it runs (no reads, no limit).
  `GET /health?deep=1` also checks each part, every one with a `status` (`ok`, `warn`, `fail`) and a time in `ms`:
  `database` (a D1 read), `kv` (a KV read), `email` (Email Sending is bound; nothing is sent, and the sender is the build's),
  `queues` (all three bound), `signing-keys` (a key signs now; only key times are read) and `release` (the release
  the database records, after a self-host, is the one running). It answers 503 when any part fails, is never cached,
  names no ids or secrets, and is limited to 10 a minute per IP. Point an uptime monitor at it every minute or two;
  `bun run smoke` checks it after every deploy.
- **Watching it:** counts go to Analytics Engine (`remy_id_auth`), one log line per change or sign-in event with no
  email, name, IP or token in it (`bun run logs`); Cloudflare's per-request logs are off. See
  [`plans/metrics-and-keys.md`](../plans/metrics-and-keys.md) and [`plans/observability.md`](../plans/observability.md).

## Upgrading Void and Vite+

Void and Vite+ ship often; a release can change how this app must be written (Void 1.19 builds the Better Auth
instance once per origin, so `src/auth.ts` may not read the request). Upgrade on a branch:

1. `bun run upgrade:check` lists what is behind and links every skipped release's notes. Read each one: "Breaking",
   "Upgrade Guide", and fixes that touch Better Auth, D1, middleware or deploys.
2. Bump the pins together: `void`, `@void/react` and `@void/md` share one version; `vite` and its `overrides` entry are
   the `@voidzero-dev/vite-plus-core` build that the new `vite-plus` depends on. Then `bun install` (Void's postinstall
   checks `src/auth.ts`).
3. Change the code the notes require, with a test that fails on the old behaviour.
4. `bunx vp check --fix --continue-on-error` (newer Oxlint/Oxfmt), then `bun run check`.
5. On the dev server: an email-code sign-in, `/account`, `/admin/*`, and `bun run prove:exchange` with
   `bun run fake:providers`.
6. Deploy (`bun run deploy`, which checks and smoke-tests), then `bun run doctor`.

## Where Things Go

- [`AGENTS.md`](../AGENTS.md) — Repo rules (oRPC contract for everything, setup round-trips, identity only).
- [`plans/`](../plans/README.md) — Plans, each with its state (active and done), indexed in `plans/README.md`.
- `src/contract/` — The oRPC contract; `src/app/` — its implementation; `src/lib/` — shared domain logic.
- `src/auth.ts` — Better Auth server config (`emailOTP`, `jwt`, `oauthProvider`, social providers, hooks).
- `cli/` — The CLI (`bun run setup`, `admin`, `doctor`, `smoke`, `logs`).
- `src/crons/`, `src/queues/` — Background jobs and queue consumers; `src/db/schema/`, `src/db/migrations/` — Remy ID's tables.
- [`clients/`](../clients/README.md) — The shared app-side client every Remy app imports (Rust core, Tauri plugin, TypeScript bindings, example app); `bun run client:check`.
