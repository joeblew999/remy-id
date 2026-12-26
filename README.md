# Remy ID

Passwordless OpenID Connect / OAuth 2.1 identity provider on Cloudflare Workers. Answers one question — _who is this person?_ — with 6-digit email codes, passkeys, Google, and Apple across 27 languages. Roles and permissions stay in your app, keyed by `sub`.

```mermaid
flowchart LR
  U["User (Web / iOS / Android)"] -->|"Email code / Passkey / Google / Apple"| ID["Remy ID (Cloudflare Worker + D1)"]
  ID -->|"OAuth 2.1 + PKCE · Ed25519 JWTs"| APP["Your App (@joeblew999/remy-id-client)"]
```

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

Full client SDK docs: [`clients/README.md`](clients/README.md). Working mobile app: [`clients/examples/capacitor-signin/`](clients/examples/capacitor-signin). Web OIDC guide: [`src/pages/docs/add-sign-in.md`](src/pages/docs/add-sign-in.md).

---

## 2. Operators — 5 commands total

Download the standalone `remy-id` binary from [GitHub Releases](https://github.com/joeblew999/remy-id/releases) (no Bun or Node required).

| Command                              | What it does                                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `remy-id setup --domain example.com` | Install or update Remy ID from nothing (writes `remy-id.instance.json`, provisions Cloudflare, deploys, configures email/secrets/Turnstile) |
| `remy-id status`                     | Check a live instance: `/health`, public pages, OIDC/JWKS, default-deny security, HTTP headers, and Turnstile (needs no secrets)            |
| `remy-id admin <area> <action>`      | Manage apps, clients, users, keys, and audit log (auto-generated from the oRPC contract; pass `--help` to any command)                      |
| `remy-id deploy`                     | Deploy an update (`--target staging` first, then production)                                                                                |
| `remy-id logs`                       | Read Cloudflare Workers Logs (last 7 days)                                                                                                  |

Every command accepts `--target <name>` (`production` or `staging`) and `--help`. Security details: [`SECURITY.md`](SECURITY.md).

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

Server: AGPL-3.0-or-later. Client library ([`clients/`](clients/README.md)): MIT.
