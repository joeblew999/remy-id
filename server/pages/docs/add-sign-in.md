---
title: Add sign-in to your app
description: Connect a Void + oRPC app via @joeblew999/remy-id-client or any standard OpenID Connect library.
order: 1
nav: Add sign-in
---

# Add sign-in to your app

Every Remy app uses the **One Remy Stack** (**Void + oRPC + D1 + Capacitor**) with `@joeblew999/remy-id-client` handling PKCE, cookies, token refresh, Bearer JWT verification, and Security Event webhooks. Standard OpenID Connect libraries also work out of the box.

[[toc]]

## One Remy Stack (Void + oRPC)

Install the SDK (`@joeblew999:registry=https://npm.pkg.github.com`):

```sh
bun add @joeblew999/remy-id-client
```

Wire auth into your Void app in ~15 lines:

```ts
// src/auth.ts
import { createRemyAuth } from "@joeblew999/remy-id-client/void";

export const auth = createRemyAuth({
  issuer: "https://id.example.com/api/auth", // must include /api/auth
  audience: "api://my-app",
  clientId: "my-app-app",
});
// src/routes/auth/[...path].ts    -> auth.handleAuth(c.req.raw)
// src/routes/api/rpc/[...path].ts -> auth.rpcHandler(appRouter)(c.req.raw)
```

Inside any oRPC procedure, call `const user = requireUser(context)` and key all database rows by `user.sub` (never email). On the Web UI, call `createRemyRpcClient<AppContract>()` from `@joeblew999/remy-id-client/rpc` — zero raw `fetch()`.

## Standard OIDC settings

| Setting                      | Value                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| Issuer                       | `https://id.example.com/api/auth` (exact, including `/api/auth`)                                       |
| Discovery                    | `/.well-known/openid-configuration` (also `/.well-known/oauth-authorization-server`)                   |
| Signing {#signing-algorithm} | `EdDSA` (Ed25519) only — no RS256/HS256                                                                |
| PKCE                         | `S256` required on every authorization code request                                                    |
| Token auth                   | `client_secret_basic` (web/service) or `none` (native public clients); `client_secret_post` is refused |
| Sign-out                     | `/api/auth/oauth2/end-session`; no back-channel logout (use [Notices](/docs/notices) instead)          |

## Scopes & sign-in hints

| Scope            | What it grants                                           |
| ---------------- | -------------------------------------------------------- |
| `openid`         | Required. Returns `id_token` with `sub`.                 |
| `profile`        | `name`, `picture`, and `locale` from `/oauth2/userinfo`. |
| `email`          | `email` and `email_verified` from `/oauth2/userinfo`.    |
| `offline_access` | Issues a rotating `refresh_token`.                       |

Pass `idp_hint=apple`, `idp_hint=google`, or `idp_hint=email` to jump straight to that sign-in method, and `prompt=login` for "Use another account".

## Tokens, lifetimes & claims

| Token                | Lifetime   | Notes                                                                                                                         |
| -------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------- |
| App access token     | 15 minutes | `typ: "at+jwt"`, `alg: "EdDSA"`, `aud` includes `api://<app-id>`, carries `scope` and `client_id`. Verified locally via JWKS. |
| Default access token | 1 hour     | Issued when no `resource` is requested.                                                                                       |
| ID token             | 10 hours   | Carries `sub`, `iss`, `aud`, `exp`, `iat`, `jti`, `sid`, `auth_time`, `nonce`, `azp`, `at_hash`.                              |
| Refresh token        | 30 days    | Single-use rotation; concurrent retries within 30 seconds succeed, replay revokes the family.                                 |

User claims returned by `/oauth2/userinfo`: `sub`, `email`, `email_verified`, `name`, `locale` (plus `staff` for first-party apps).
