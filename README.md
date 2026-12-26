# Remy ID

Passwordless OpenID Connect / OAuth 2.1 identity provider on Cloudflare Workers. Answers one question — _who is this person?_ — with 6-digit email codes, passkeys, Google, and Apple across 27 languages. Roles and permissions stay in your app, keyed by `sub`.

**Try it live:**

- **Production:** [Sign in](https://remy-id.ubuntusoftware.net/sign-in) · [Live Docs](https://remy-id.ubuntusoftware.net/docs) · [Health](https://remy-id.ubuntusoftware.net/health) · [OIDC Discovery](https://remy-id.ubuntusoftware.net/.well-known/openid-configuration)
- **Staging:** [Sign in](https://remy-id-staging.ubuntusoftware.net/sign-in) · [Live Docs](https://remy-id-staging.ubuntusoftware.net/docs) · [Health](https://remy-id-staging.ubuntusoftware.net/health) · [OIDC Discovery](https://remy-id-staging.ubuntusoftware.net/.well-known/openid-configuration)
- **Live Consumer App (Protected Cloudflare Worker API):** [Try full OAuth 2.1 PKCE → `/api/me` JWT verification](https://remy-id-protected-api.gedw99.workers.dev)
- **Verify live security yourself (zero setup):** `remy-id status --url https://remy-id.ubuntusoftware.net`

```mermaid
flowchart LR
  U["User (Web / iOS / Android)"] -->|"Email code / Passkey / Google / Apple"| ID["Remy ID (Cloudflare Worker + D1)"]
  ID -->|"OAuth 2.1 + PKCE · Ed25519 JWTs"| APP["Your App (@joeblew999/remy-id-client)"]
```

### Repo map

| Folder                                      | What it is                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [`server/`](server)                         | Remy ID itself (OIDC / OAuth 2.1 Identity Provider on Cloudflare Workers + Web UI + `/docs`) |
| [`cli/`](cli)                               | `remy-id` CLI (`setup`, `status`, `admin`, `deploy`, `logs`)                                 |
| [`sdk/`](sdk)                               | `@joeblew999/remy-id-client` published package (`./capacitor` + `./verify`)                  |
| [`apps/mobile/`](apps/mobile)               | Real Capacitor 9 iOS & Android app signing in with Remy ID                                   |
| [`apps/protected-api/`](apps/protected-api) | Real Cloudflare Worker API verifying Remy ID JWTs locally                                    |
| [`tests/`](tests)                           | Server and CLI test suite                                                                    |

---

## 1. App developers — add sign-in in 3 steps

1. **Register your app** in `/admin/apps` (or via CLI: `remy-id admin clients register --name "My App" --redirect-uris "https://app.example.com/callback"`).
2. **Install the client package (works in Node 20+, Cloudflare Workers, Deno, Bun, and Capacitor 9):**
   ```sh
   # .npmrc: @joeblew999:registry=https://npm.pkg.github.com
   npm install @joeblew999/remy-id-client
   ```
3. **Sign in (mobile/Capacitor) & verify tokens (API):**
   ```ts
   // Mobile (Capacitor 9, iOS & Android)
   import { createRemyId } from "@joeblew999/remy-id-client/capacitor";

   const auth = createRemyId({
     issuer: "https://remy-id.ubuntusoftware.net/api/auth",
     clientId: "your-client-id",
     redirectUri: "myapp://auth/callback",
     resource: "api://your-app",
   });
   const session = await auth.signIn();
   ```
   ```ts
   // Backend API (Cloudflare Workers / Node 20+ / Deno / Bun — zero Capacitor deps)
   import { createAccessTokenVerifier } from "@joeblew999/remy-id-client/verify";

   const verifier = createAccessTokenVerifier({
     issuer: "https://remy-id.ubuntusoftware.net/api/auth",
     audience: "api://your-app",
   });
   const { sub } = await verifier.verify(bearerToken);
   ```

Full SDK docs: [`sdk/README.md`](sdk/README.md). Mobile app (iOS & Android): [`apps/mobile/`](apps/mobile). Protected Cloudflare Worker API: [`apps/protected-api/`](apps/protected-api). Web OIDC guide: [`server/pages/docs/add-sign-in.md`](server/pages/docs/add-sign-in.md).

---

## 2. Operators — 5 commands total

Manage or audit any live instance with the standalone `remy-id` binary from [GitHub Releases](https://github.com/joeblew999/remy-id/releases) (no Bun, Node, or checkout required) or via the `/admin` web UI. To deploy server code to your own Cloudflare account, clone this repo and run the exact same `setup` / `deploy` commands (`mise install && bun install`).

| Command                            | What it does                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `remy-id setup --target staging`   | Provision/configure Cloudflare resources, email, secrets, Turnstile, Google/Apple/MCP, or tear down (`--remove-all`)                  |
| `remy-id status --url https://...` | Check any live instance (zero config/secrets): `/health`, public pages, OIDC/JWKS, default-deny security, HTTP headers, and Turnstile |
| `remy-id admin <area> <action>`    | Manage apps, clients, users, keys, and audit log (auto-generated from the oRPC contract; pass `--help` to any command)                |
| `remy-id deploy --target staging`  | Deploy an update from a checkout (`--target staging` first, then production)                                                          |
| `remy-id logs --target staging`    | Read Cloudflare Workers Logs (last 7 days)                                                                                            |

Every command accepts `--target <name>` (`production` or `staging`) and `--help`. Full guide: [`server/pages/docs/run-your-own.md`](server/pages/docs/run-your-own.md). Security proof: [`SECURITY.md`](SECURITY.md).

---

## 3. Contributors — 5 daily commands

Prerequisites: [mise](https://mise.jdx.dev) (`mise install && bun install`).

| Command                              | What it does                                                                 | Typical time |
| ------------------------------------ | ---------------------------------------------------------------------------- | ------------ |
| `bun run dev`                        | Run locally (Paraglide i18n auto-compiles in Vite)                           | instant      |
| `bun run check`                      | Fast format + lint + typecheck + unit/client tests                           | ~1.5s        |
| `bun run test`                       | Full Worker build + integration test suite                                   | ~30s         |
| `bun run deploy -- --target staging` | Full gate → deploy staging → restore `void.lock.json` → live check           | ~1.5m        |
| `bun run release`                    | Verify clean `main` + full CI + `CHANGELOG.md`, then tag & push `v<version>` | ~1m          |

Operator commands in a checkout use the exact same 5 names: `bun run setup`, `bun run status`, `bun run admin`, `bun run deploy`, `bun run logs`.

Architecture rules: [`AGENTS.md`](AGENTS.md).

---

## Licence

Server: AGPL-3.0-or-later. Client library ([`clients/`](packages/client/README.md)): MIT.
