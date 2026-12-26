# Remy ID

Passwordless OpenID Connect / OAuth 2.1 identity provider on **Cloudflare Workers + Void + oRPC**. Answers one question — _who is this person?_ — with 6-digit email codes, passkeys, Google, and Apple across 27 languages. Roles and per-user data stay in your app's Void D1 database, keyed by `sub`.

**Try it live right now (zero install):**

- **Production IdP:** [Sign in](https://remy-id.ubuntusoftware.net/sign-in) · [Live Docs](https://remy-id.ubuntusoftware.net/docs) · [Health](https://remy-id.ubuntusoftware.net/health) · [OIDC Discovery](https://remy-id.ubuntusoftware.net/.well-known/openid-configuration)
- **Staging IdP:** [Sign in](https://remy-id-staging.ubuntusoftware.net/sign-in) · [Live Docs](https://remy-id-staging.ubuntusoftware.net/docs) · [Health](https://remy-id-staging.ubuntusoftware.net/health) · [OIDC Discovery](https://remy-id-staging.ubuntusoftware.net/.well-known/openid-configuration)
- **Live Reference App (Void + oRPC + D1 + Web + Mobile):**
  - **Production:** [https://remy-id-worker.gedw99.workers.dev](https://remy-id-worker.gedw99.workers.dev) ([Health](https://remy-id-worker.gedw99.workers.dev/health))
  - **Staging:** [https://remy-id-worker-staging.gedw99.workers.dev](https://remy-id-worker-staging.gedw99.workers.dev) ([Health](https://remy-id-worker-staging.gedw99.workers.dev/health))
- **Verify live security yourself (standalone binary, zero setup):** `remy-id status --url https://remy-id.ubuntusoftware.net`

```mermaid
flowchart LR
  U["Web (Void React) & Mobile (Capacitor 9)"] -->|"Typed oRPC (apps/contract.ts via sdk/rpc)"| APP["apps/web/ · Void Worker + D1 (sdk/void)"]
  U -->|"Email code / Passkey / Google / Apple"| ID["server/ · Remy ID (Void Worker + D1)"]
  ID -->|"OAuth 2.1 + PKCE · Ed25519 JWTs · SET webhooks"| APP
```

## Repo map — One Remy Stack

Every Remy app uses the **exact same opinionated stack** (**Void + oRPC + D1 + Capacitor**) with all auth plumbing living once in `sdk/`:

| Folder                                 | What it is                                                                                                                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`server/`](server)                    | Remy ID itself (OIDC / OAuth 2.1 Identity Provider on Void + Cloudflare Workers + Web UI + `/docs`)                                                 |
| [`cli/`](cli)                          | `remy-id` CLI (`setup`, `status`, `admin`, `deploy`, `logs`)                                                                                        |
| [`sdk/`](sdk)                          | `@joeblew999/remy-id-client`: `./void` (Void + oRPC server auth), `./rpc` (typed Web/Mobile client), `./capacitor` (iOS/Android), `./verify` (JWKS) |
| [`apps/contract.ts`](apps/contract.ts) | Single typed oRPC contract shared by both `apps/web/` and `apps/mobile/`                                                                            |
| [`apps/web/`](apps/web)                | Real Void + oRPC + D1 reference app (Web UI + Mobile API, DRY staging & production `deploy.ts`)                                                     |
| [`apps/mobile/`](apps/mobile)          | Real Capacitor 9 iOS & Android app calling `apps/web` through the same typed `apps/contract.ts`                                                     |
| [`tests/`](tests)                      | Server and CLI test suite                                                                                                                           |

---

## From 0 to the full system working everywhere

### Step 0 — Clone and install

Requires a Cloudflare account and [mise](https://mise.jdx.dev) (installs the pinned Bun + Node versions automatically):

```sh
git clone https://github.com/joeblew999/remy-id && cd remy-id
mise install && bun install
```

Verify everything locally (~1.5s):

```sh
bun run check
```

### Step 1 — Deploy your Remy ID server (`server/`)

Edit [`remy-id.instance.json`](remy-id.instance.json) with your own domain and environments, then provision and deploy **staging first**, then **production** (DRY target config in [`void.config.ts`](void.config.ts)):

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

Point its callbacks and Security Event Token (`eventsUri`) at your staging and production Void apps:

```sh
# Staging
bun run admin -- --target staging clients update --client-id my-app-app \
  --redirect-uris "com.example.myapp:/oauth/callback" \
  --redirect-uris "http://127.0.0.1/oauth/callback" \
  --redirect-uris "http://localhost:5173/auth/callback" \
  --redirect-uris "https://my-app-staging.<your-subdomain>.workers.dev/auth/callback" \
  --events-uri "https://my-app-staging.<your-subdomain>.workers.dev/auth/events"

# Production
bun run admin -- clients update --client-id my-app-app \
  --redirect-uris "com.example.myapp:/oauth/callback" \
  --redirect-uris "http://127.0.0.1/oauth/callback" \
  --redirect-uris "http://localhost:5173/auth/callback" \
  --redirect-uris "https://my-app.<your-subdomain>.workers.dev/auth/callback" \
  --events-uri "https://my-app.<your-subdomain>.workers.dev/auth/events"
```

### Step 3 — Run and deploy the Void + oRPC + D1 app (`apps/web/`)

`apps/web/` uses one DRY target table ([`apps/web/targets.ts`](apps/web/targets.ts)) and one [`apps/web/void.config.ts`](apps/web/void.config.ts) — the exact same staging-before-production workflow as `server/`:

```sh
bun install --cwd apps/web
bun run --cwd apps/web dev                       # local Void + D1 at http://localhost:5173

# Deploy staging first, then production (Void provisions D1, applies migrations, verifies live)
bun run --cwd apps/web deploy -- --target staging
bun run --cwd apps/web deploy
```

Open your deployed app URL, click **Sign in with Remy ID**, and save notes into Void D1 keyed by your Remy ID `sub`.

### Step 4 — Run the iOS & Android mobile app (`apps/mobile/`)

Requires **Node.js 24+**, **iOS 16+ (Xcode 27)** for iOS, and **Android minSdk 26 / compileSdk 37** for Android. `apps/mobile/` imports the **exact same** [`apps/contract.ts`](apps/contract.ts) and calls `apps/web/` via `@joeblew999/remy-id-client/rpc` (zero raw `fetch()`):

```sh
bun install --cwd apps/mobile
bun run --cwd apps/mobile build
bun run --cwd apps/mobile ios                    # launches on iOS Simulator
bun run --cwd apps/mobile ios:device             # builds, signs & installs wirelessly onto your paired iPhone over Wi-Fi
bun run --cwd apps/mobile android                # launches on Android Emulator
bun run --cwd apps/mobile prove                  # runs Maestro end-to-end sign-in tests
```

_(First-time physical iPhone setup: run `bun run --cwd apps/mobile ios:device -- --open` once in Xcode to select your Apple Team under **Signing & Capabilities** and register your iPhone; every wireless install after that is a single command.)_

Tap **Sign in with email** → tap **Load session, notes & devices** → tap **Create note in Void D1** or **Register push device in Void D1**. Notes and devices created on Mobile appear immediately on Web for the same Remy ID `sub`.

### Step 5 — Build your next Remy app with `sdk/` (`@joeblew999/remy-id-client`)

Every new Remy app needs ~15 lines of auth wiring total:

```ts
// 1. Backend (Void + oRPC) — apps/web/src/auth.ts + routes/
import { createRemyAuth, requireUser } from "@joeblew999/remy-id-client/void";

export const auth = createRemyAuth({
  issuer: "https://remy-id.ubuntusoftware.net/api/auth",
  audience: "api://my-app",
  clientId: "my-app-app",
});
// routes/auth/[...path].ts    -> auth.handleAuth(c.req.raw)
// routes/api/rpc/[...path].ts -> auth.rpcHandler(appRouter)(c.req.raw)
// Inside any oRPC procedure   -> const user = requireUser(context); // user.sub
```

```ts
// 2. Web UI (Void page) — HttpOnly cookies + automatic refresh
import { createRemyRpcClient } from "@joeblew999/remy-id-client/rpc";
import type { AppContract } from "../contract";

export const rpc = createRemyRpcClient<AppContract>();
const me = await rpc.me();
```

```ts
// 3. Mobile UI (Capacitor 9) — Bearer JWT + automatic 401 refresh
import { createRemyId } from "@joeblew999/remy-id-client/capacitor";
import { createRemyRpcClient } from "@joeblew999/remy-id-client/rpc";
import type { AppContract } from "../contract";

const remyId = createRemyId({
  issuer: "https://remy-id.ubuntusoftware.net/api/auth",
  clientId: "my-app-app",
  redirectUri: "com.example.myapp:/oauth/callback",
  resource: "api://my-app",
});
const rpc = createRemyRpcClient<AppContract>({
  origin: "https://my-app.workers.dev",
  auth: remyId,
});
const me = await rpc.me();
```

Full SDK reference: [`sdk/README.md`](sdk/README.md).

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

| Command                | What it does                                                                 | Typical time |
| ---------------------- | ---------------------------------------------------------------------------- | ------------ |
| `bun run dev`          | Run locally (Paraglide i18n auto-compiles in Vite)                           | instant      |
| `bun run check`        | Format, lint, typecheck, unit + SDK + docs-sync tests                        | ~1.5s        |
| `bun run test`         | Full Worker build + all 75 integration suites                                | ~30s         |
| `bun run client:check` | Build, typecheck, test, and lint `sdk/`, `apps/web/`, and `apps/mobile/`     | ~5s          |
| `bun run release`      | Verify clean `main` + full CI + `CHANGELOG.md`, then tag & push `v<version>` | ~1m          |

Architecture rules: [`AGENTS.md`](AGENTS.md).

---

## Licence

Server: AGPL-3.0-or-later. SDK & apps ([`sdk/`](sdk/LICENSE)): MIT.
