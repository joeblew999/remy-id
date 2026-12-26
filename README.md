# Remy ID

Shared OpenID Connect / OAuth 2.1 identity provider on Cloudflare Workers. Answers one question — _who is this person?_ — with passwordless sign-in (6-digit email codes, Google, Apple, passkeys) across 27 languages. Roles, teams, and permissions stay in each app, keyed by `sub`.

```mermaid
flowchart LR
  U["End User<br/>(Web / iOS / Android)"] -->|"Passwordless sign-in<br/>(Email code / Passkey / Google / Apple)"| ID["Remy ID<br/>Cloudflare Worker + D1<br/>Ed25519 JWKS"]
  ID -->|"OAuth 2.1 + PKCE<br/>ID & Access Tokens"| APP["Your App<br/>(@joeblew999/remy-id-client)"]
  ID -.->|"Signed lifecycle notices<br/>(disable / purge)"| APP
  STAFF["Staff / Operator"] -->|"OIDC + Staff-only"| ID
```

**Security & live proof:** See [`SECURITY.md`](SECURITY.md) and run `bun run verify:security` (or `bun run verify:security -- --url https://id.example.com`) to verify OIDC/JWKS, default-deny on MCP/oRPC/Admin, HTTP security headers, and Turnstile live.

---

## 1. End users

Public screens: `/sign-in`, `/consent`, and `/account` (manage linked sign-in methods, passkeys, active sessions, language, and account deletion).

---

## 2. App developers (connecting your app)

Install the single client package `@joeblew999/remy-id-client` (published to GitHub Packages and attached as a `.tgz` on every [GitHub Release](https://github.com/joeblew999/remy-id/releases)):

```sh
# .npmrc: @joeblew999:registry=https://npm.pkg.github.com
bun add @joeblew999/remy-id-client
```

- **Mobile apps (Capacitor 9, iOS & Android):** `import { createRemyId } from "@joeblew999/remy-id-client/capacitor"`. Working example: [`clients/examples/capacitor-signin/`](clients/examples/capacitor-signin).
- **APIs verifying access tokens:** `import { createAccessTokenVerifier } from "@joeblew999/remy-id-client/verify"` (no Capacitor dependencies). Details: [`clients/README.md`](clients/README.md).
- **Web apps:** use any standard OIDC library with EdDSA (Ed25519) + PKCE against issuer `https://<host>/api/auth`. Guide: [`src/pages/docs/add-sign-in.md`](src/pages/docs/add-sign-in.md).
- **Account lifecycle notices:** receive signed Security Event Tokens (`account-disabled`, `account-enabled`, `account-purged`) — see [`src/pages/docs/notices.md`](src/pages/docs/notices.md).
- **AI agents:** [`public/llms.txt`](public/llms.txt) and [`skills/remy-id/SKILL.md`](skills/remy-id/SKILL.md).

---

## 3. Operators & self-hosters (running your own instance)

Download the standalone `remy-id` binary for your OS from [GitHub Releases](https://github.com/joeblew999/remy-id/releases) (no Bun or Node.js required), then run **one command**:

```sh
remy-id self-host --domain example.com
```

It writes `remy-id.instance.json` automatically if missing, uses your `wrangler login` (or `CLOUDFLARE_API_TOKEN`), creates D1, KV, queues, email sending, Turnstile, and the Worker, and runs a live smoke test. Run the same command again to update (new migrations only; secrets and data are kept).

Common operator commands:

| Command                              | Purpose                                                               |
| ------------------------------------ | --------------------------------------------------------------------- |
| `remy-id self-host --target <env>`   | Install or update a release from zero config through Cloudflare's API |
| `remy-id doctor --target <env>`      | Check readiness and drift                                             |
| `remy-id smoke --target <env>`       | Live external smoke test                                              |
| `remy-id admin --target <env>`       | Manage apps, OAuth clients, users, audit log, and signing keys        |
| `remy-id mcp connect --target <env>` | Print or apply Claude Code / MCP client connection (no secret needed) |
| `remy-id backup --target <env>`      | Export D1 to a timestamped `.sql` file                                |
| `remy-id remove --target <env>`      | Tear down an unprotected environment (backs up first, verifies clean) |

Full self-hosting guide: [`src/pages/docs/run-your-own.md`](src/pages/docs/run-your-own.md).

---

## 4. Contributors (developing in this repo)

Prerequisites: [mise](https://mise.jdx.dev) (`mise install && bun install`).

### Daily development & SDLC (Local → Staging → Production → Release)

| Stage                       | Command                                                                                  | Typical time |
| --------------------------- | ---------------------------------------------------------------------------------------- | ------------ |
| Local dev                   | `bun run dev` (or `bunx vp dev` with no secrets)                                         | instant      |
| Fast inner-loop check       | `bun run check:fast` (format, lint, typecheck, pure unit + client tests)                 | ~4s          |
| Full gate (pre-deploy / CI) | `bun run check` (full build + all 75 integration/Worker suites, quiet output)            | ~45s         |
| Mobile & JS client check    | `bun run client:check` (and `bun run client:prove` on iOS/Android)                       | ~10s         |
| Stage & verify              | `bun run deploy -- --target staging && bun run verify:security -- --target staging`      | ~2m          |
| Production & verify         | `bun run deploy && bun run verify:security`                                              | ~2m          |
| Release                     | `bun run release` (verifies clean main + checks + CHANGELOG, tags & pushes `v<version>`) | ~1m          |

### Mobile E2E proof (Capacitor iOS & Android)

Boot an iPhone simulator and/or Android emulator, then run one command:

```sh
bun run client:prove                   # auto-starts local Remy ID on :5174, builds, installs, runs Maestro E2E, cleans up
bun run client:prove -- --staging      # run the same E2E flows against staging
bun run client:ios                     # build & open the example app on iOS simulator
bun run client:android                 # build & open the example app on Android emulator
```

### Deploying & releasing (always stage before production)

```sh
bun run deploy -- --target staging     # gate → deploy → auto-sync missing secrets → live smoke
bun run deploy                         # deploy production (restores production void.lock.json)
bun run release                        # verify clean main + checks + CHANGELOG, then tag & push v<version>
bun run self-host:selftest             # prove full standalone binary + bundle lifecycle on a throwaway Cloudflare instance
```

### Operator & admin commands in a checkout

```sh
bun run setup -- --target staging      # walk setup steps idempotently (or `bun run setup <item>`)
bun run doctor -- --target staging     # readiness report
bun run smoke -- --target staging      # live smoke check
bun run admin -- --help                # manage apps, clients, users, keys, audit
bun run logs -- --target staging       # read Cloudflare Workers Logs
```

Detailed operations runbook: [`docs/operations.md`](docs/operations.md). Architecture rules: [`AGENTS.md`](AGENTS.md). Active plans: [`plans/README.md`](plans/README.md).

---

## Licence

Server: AGPL-3.0-or-later. Client libraries in [`clients/`](clients/README.md): MIT.
