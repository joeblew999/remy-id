# `@joeblew999/remy-id-client`

The official Remy ID SDK for the **One Remy Stack** (**Void + oRPC + Capacitor**):

| Entrypoint                                 | What it provides                                                                                                                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@joeblew999/remy-id-client/void`**      | `createRemyAuth()` + `requireUser()`: Void auth routes (`/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/events` with Ed25519 JWKS SET verification), `isRevoked` hook, `id_token` profile claims, and `rpcHandler(router)` |
| **`@joeblew999/remy-id-client/rpc`**       | `createRemyRpcClient<Contract>()`: typed oRPC client for Web (`HttpOnly` cookies) and Mobile (`Bearer` JWT + automatic 401 refresh)                                                                                                |
| **`@joeblew999/remy-id-client/capacitor`** | `createRemyId()`: native iOS & Android OAuth 2.1 + PKCE (`S256`), Sign in with Apple/Google, and OS keychain/keystore refresh storage                                                                                              |
| **`@joeblew999/remy-id-client/ui`**        | `<RemyAppShell>`, `<RemyPageTitle>`, `useCoversTabBar`, `useNativeFeel`, `useTarget`, `useOverlay`, `confirm`, `<RemySheet>`, `toast` (import `@joeblew999/remy-id-client/ui.css` once)                                            |
| **`@joeblew999/remy-id-client/verify`**    | `createAccessTokenVerifier()`: low-level local Ed25519 JWKS verification for access tokens (`at+jwt`) and Security Event Tokens (`secevent+jwt`, zero dependencies)                                                                |

Reference apps in this repo:

- [`../apps/contract.ts`](../apps/contract.ts) — Shared oRPC contract
- [`../apps/web/`](../apps/web) — Real Void + oRPC + D1 + R2 app (Web UI + Mobile API, staging + production deploy)
- [`../apps/mobile/`](../apps/mobile) — Real Capacitor 9 iOS & Android app calling `apps/web` through the same typed contract

---

## Install

Published to GitHub Packages and attached as a `.tgz` on every [GitHub Release](https://github.com/joeblew999/remy-id/releases).

```sh
# .npmrc
@joeblew999:registry=https://npm.pkg.github.com
```

```sh
bun add @joeblew999/remy-id-client
# or: npm install @joeblew999/remy-id-client
```

---

## 1. Void + oRPC Backend (`@joeblew999/remy-id-client/void`)

```ts
import { createRemyAuth, requireUser } from "@joeblew999/remy-id-client/void";
import type { RemyRpcContext } from "@joeblew999/remy-id-client/void";

export const auth = createRemyAuth({
  issuer: "https://remy-id.ubuntusoftware.net/api/auth",
  audience: "api://my-app",
  clientId: "my-app-app",
  // Optional: enforce immediate revocation when Remy ID pushes a signed RISC SET to POST /auth/events
  onSecurityEvent: async (event) => {
    /* persist event.sub on account-disabled/account-purged */
  },
  isRevoked: async ({ sub }) => false,
});

// src/routes/auth/[...path].ts    -> auth.handleAuth(c.req.raw)
// src/routes/api/rpc/[...path].ts -> auth.rpcHandler(appRouter)(c.req.raw)
// Inside any oRPC procedure       -> const user = requireUser(context); // user.sub, user.email, user.name
```

## 2. Typed Web & Mobile RPC Client (`@joeblew999/remy-id-client/rpc`)

```ts
// Web (Void React page — HttpOnly cookies + automatic refresh)
import { createRemyRpcClient } from "@joeblew999/remy-id-client/rpc";
import type { AppContract } from "../contract";

export const rpc = createRemyRpcClient<AppContract>();
const me = await rpc.me();
```

```ts
// Mobile (Capacitor 9 — Bearer JWT + automatic 401 refresh)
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

## 3. Shared Web & Mobile Shell (`@joeblew999/remy-id-client/ui`)

```tsx
import "@joeblew999/remy-id-client/ui.css";
import { RemyAppShell, RemyPageTitle, confirm, toast } from "@joeblew999/remy-id-client/ui";
```

Provides stuck frosted top bar + iOS Large Title scroll handover, collapsible desktop icon-rail sidebar (RTL-safe), stuck mobile bottom tab bar (`useCoversTabBar`), Dark Mode (`prefers-color-scheme: dark`), iOS WKWebView native feel (`useNativeFeel`), Android hardware Back + overlay stack (`useOverlay`), `confirm()`, `<RemySheet>`, and safe-area-aware `toast`.

---

## Security guarantees

- OAuth 2.1 public client with PKCE `S256`, `state`, `nonce`, and `iss` validation (RFC 9207).
- Web tokens stay in `HttpOnly; Secure; SameSite=Lax` cookies; code exchange and refresh happen server-side in your Void Worker.
- Mobile refresh tokens live in iOS Keychain / Android Keystore; access tokens stay in memory and are verified locally via Ed25519 JWKS (`typ: "at+jwt"`, `alg: "EdDSA"`, exact `iss`, matching `aud`).
- Incoming Security Event Tokens at `POST /auth/events` are cryptographically verified against Remy ID's JWKS (`typ: "secevent+jwt"`, `alg: "EdDSA"`, exact `iss`, matching `aud`) before `onSecurityEvent` runs.

## Licence

MIT ([`LICENSE`](LICENSE)).
