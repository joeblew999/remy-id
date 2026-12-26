# Remy ID

Passwordless OpenID Connect / OAuth 2.1 identity provider on Cloudflare Workers. Answers one question — _who is this person?_ — with 6-digit email codes, passkeys, Google, and Apple across 27 languages. Roles and permissions stay in your app, keyed by `sub`.

**Try it live right now (zero install):**

- **Production IdP:** [Sign in](https://remy-id.ubuntusoftware.net/sign-in) · [Live Docs](https://remy-id.ubuntusoftware.net/docs) · [Health](https://remy-id.ubuntusoftware.net/health) · [OIDC Discovery](https://remy-id.ubuntusoftware.net/.well-known/openid-configuration)
- **Staging IdP:** [Sign in](https://remy-id-staging.ubuntusoftware.net/sign-in) · [Live Docs](https://remy-id-staging.ubuntusoftware.net/docs) · [Health](https://remy-id-staging.ubuntusoftware.net/health) · [OIDC Discovery](https://remy-id-staging.ubuntusoftware.net/.well-known/openid-configuration)
- **Live Consumer App (Protected Cloudflare Worker API):** [Try full OAuth 2.1 PKCE → `/api/me` JWT verification](https://remy-id-protected-api.gedw99.workers.dev)
- **Verify live security yourself (standalone binary, zero setup):** `remy-id status --url https://remy-id.ubuntusoftware.net`

```mermaid
flowchart LR
  U["User (Web / iOS / Android)"] -->|"Email code / Passkey / Google / Apple"| ID["server/ · Remy ID (Cloudflare Worker + D1)"]
  ID -->|"OAuth 2.1 + PKCE · Ed25519 JWTs"| APP["apps/mobile & apps/protected-api · via sdk/"]
```

## Repo map

| Folder                                      | What it is                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [`server/`](server)                         | Remy ID itself (OIDC / OAuth 2.1 Identity Provider on Cloudflare Workers + Web UI + `/docs`) |
| [`cli/`](cli)                               | `remy-id` CLI (`setup`, `status`, `admin`, `deploy`, `logs`)                                 |
| [`sdk/`](sdk)                               | `@joeblew999/remy-id-client` published package (`./capacitor` + `./verify`)                  |
| [`apps/protected-api/`](apps/protected-api) | Real Cloudflare Worker API + web sign-in page verifying Remy ID JWTs locally                 |
| [`apps/mobile/`](apps/mobile)               | Real Capacitor 9 iOS & Android app signing in with Remy ID and calling `apps/protected-api`  |
| [`tests/`](tests)                           | Server and CLI test suite                                                                    |

---

## From 0 to the full system working everywhere

### Step 0 — Clone and install

Requires a Cloudflare account and [mise](https://mise.jdx.dev) (installs the pinned Bun + Node versions automatically):

```sh
git clone https://github.com/joeblew999/remy-id && cd remy-id
mise install && bun install
```

Authenticate with Cloudflare (`export CLOUDFLARE_API_TOKEN=...` or `npx wrangler login`) and verify everything locally (~1.5s):

```sh
bun run check
```

### Step 1 — Deploy your Remy ID server (`server/`)

Edit [`remy-id.instance.json`](remy-id.instance.json) with your own domain and environments, then provision and deploy **staging first**, then **production**:

```sh
# Staging
bun run setup -- --target staging
bun run deploy -- --target staging
bun run status -- --target staging       # 23 live OIDC, default-deny, header & Turnstile checks

# Production
bun run setup -- --target production
bun run deploy
bun run status
```

### Step 2 — Register an app on your Remy ID (`cli/` or `/admin`)

Register your app once to create its OAuth client and JWT audience (`api://my-app`):

```sh
bun run setup -- app add my-app \
  --name "My App" \
  --ios com.example.myapp --no-apple \
  --android com.example.myapp \
  --desktop-loopback
```

Add your web API callback URL to the registered client:

```sh
bun run admin -- clients update my-app-app \
  --redirect-uris "com.example.myapp:/oauth/callback" \
  --redirect-uris "http://127.0.0.1/callback" \
  --redirect-uris "http://localhost:8787/callback" \
  --redirect-uris "https://remy-id-protected-api.<your-subdomain>.workers.dev/callback"
```

### Step 3 — Deploy your protected Cloudflare Worker API (`apps/protected-api/`)

Update `REMY_ID_ISSUER`, `REMY_ID_AUDIENCE` (`api://my-app`), and `REMY_ID_CLIENT_ID` (`my-app-app`) in [`apps/protected-api/wrangler.jsonc`](apps/protected-api/wrangler.jsonc), then run locally or deploy live to Cloudflare Workers (standard npm — no root repo required):

```sh
cd apps/protected-api
npm install
npm test             # runs Ed25519 JWT verification tests
npm run dev          # local Worker at http://localhost:8787
npm run deploy       # live on Cloudflare Workers
```

Open your deployed Worker URL in a browser, click **Sign in with Remy ID**, and watch `GET /api/me` verify your Ed25519 JWT locally against Remy ID's JWKS.

### Step 4 — Run the iOS & Android mobile app (`apps/mobile/`)

Point `REMY_ID_ORIGIN` and `PROTECTED_API_ORIGIN` at your deployed Remy ID and `apps/protected-api` Worker, then build and launch on a simulator or emulator:

```sh
cd apps/mobile
npm install
npm run build
npm run ios          # launches on iOS Simulator (requires Xcode)
npm run android      # launches on Android Emulator (requires Android Studio)
npm run prove        # runs Maestro end-to-end sign-in tests
```

Tap **Sign in with email** → tap **Call protected API (`/api/me`)**.

### Step 5 — Use the SDK in your own existing app (`sdk/`)

Install [`@joeblew999/remy-id-client`](sdk/README.md) in any Node 20+, Cloudflare Workers, Deno, Bun, or Capacitor 9 project:

```sh
# .npmrc: @joeblew999:registry=https://npm.pkg.github.com
npm install @joeblew999/remy-id-client
```

```ts
// Mobile (Capacitor 9, iOS & Android)
import { createRemyId } from "@joeblew999/remy-id-client/capacitor";

const auth = createRemyId({
  issuer: "https://remy-id.ubuntusoftware.net/api/auth",
  clientId: "my-app-app",
  redirectUri: "com.example.myapp:/oauth/callback",
  resource: "api://my-app",
});
const session = await auth.signIn();
```

```ts
// Backend API (Cloudflare Workers / Node 20+ / Deno / Bun — zero Capacitor deps)
import { createAccessTokenVerifier } from "@joeblew999/remy-id-client/verify";

const verifier = createAccessTokenVerifier({
  issuer: "https://remy-id.ubuntusoftware.net/api/auth",
  audience: "api://my-app",
});
const { sub } = await verifier.verify(bearerToken);
```

Full SDK reference: [`sdk/README.md`](sdk/README.md). Web OIDC guide: [`server/pages/docs/add-sign-in.md`](server/pages/docs/add-sign-in.md).

---

## Daily command reference

### Operators — 5 commands (identical in a checkout and the standalone `remy-id` binary)

Download the standalone `remy-id` binary from [GitHub Releases](https://github.com/joeblew999/remy-id/releases) (no Bun, Node, or checkout required for `status`, `admin`, `logs`, or `setup <item>`), or manage everything at `/admin`:

| Command (`remy-id …` / `bun run …`)         | What it does                                                                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `setup [--target <env>]`                    | Provision/configure Cloudflare resources, email, secrets, Turnstile, Google/Apple/MCP, apps, or tear down (`--remove-all`) |
| `status [--url <origin> \| --target <env>]` | Live 23-check audit: `/health`, pages, OIDC/JWKS, default-deny security, HTTP headers, and Turnstile (zero secrets)        |
| `admin <area> <action> [--target <env>]`    | Manage apps, clients, users, keys, and audit log (auto-generated from the oRPC contract; pass `--help` to any command)     |
| `deploy [--target <env>]`                   | Full CI gate → deploy Worker → sync missing secrets → live `status` check (staging first, then production)                 |
| `logs [--target <env>]`                     | Read Cloudflare Workers Logs (last 7 days)                                                                                 |

Security model & live verification details: [`SECURITY.md`](SECURITY.md). Full operations guide: [`server/pages/docs/run-your-own.md`](server/pages/docs/run-your-own.md).

### Contributors — 5 daily commands

| Command                | What it does                                                                       | Typical time |
| ---------------------- | ---------------------------------------------------------------------------------- | ------------ |
| `bun run dev`          | Run locally (Paraglide i18n auto-compiles in Vite)                                 | instant      |
| `bun run check`        | Format, lint, typecheck, unit + SDK + `protected-api` + docs-sync tests            | ~1.5s        |
| `bun run test`         | Full Worker build + all 75 integration suites                                      | ~30s         |
| `bun run client:check` | Build, typecheck, test, and lint `sdk/`, `apps/mobile/`, and `apps/protected-api/` | ~5s          |
| `bun run release`      | Verify clean `main` + full CI + `CHANGELOG.md`, then tag & push `v<version>`       | ~1m          |

Architecture rules: [`AGENTS.md`](AGENTS.md).

---

## Licence

Server: AGPL-3.0-or-later. SDK & apps ([`sdk/`](sdk/LICENSE)): MIT.
