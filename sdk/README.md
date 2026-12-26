# `@joeblew999/remy-id-client`

The official Remy ID client SDK for **mobile apps (Capacitor 9 on iOS & Android)** and **backend APIs (Node 20+, Cloudflare Workers, Deno, Bun)**. Zero passwords, Ed25519 JWKS verification, OAuth 2.1 + PKCE (`S256`), and OS keychain/keystore refresh-token storage.

| Folder                                            | What it is                                                                                                                                       |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`src/`](src)                                     | `@joeblew999/remy-id-client` package (`./capacitor` for mobile sign-in, `./verify` for API JWT verification — zero Capacitor deps on `./verify`) |
| [`../apps/mobile/`](../apps/mobile)               | Real Capacitor 9 mobile app (iOS & Android) using `@joeblew999/remy-id-client/capacitor`, with Maestro end-to-end tests                          |
| [`../apps/protected-api/`](../apps/protected-api) | Real Cloudflare Worker API verifying Remy ID JWTs locally via `@joeblew999/remy-id-client/verify`                                                |

---

## Install

Published to GitHub Packages and attached as a `.tgz` on every [GitHub Release](https://github.com/joeblew999/remy-id/releases).

```sh
# .npmrc
@joeblew999:registry=https://npm.pkg.github.com
```

```sh
npm install @joeblew999/remy-id-client
# or: pnpm add @joeblew999/remy-id-client
```

---

## 1. Register your app

Register your app once in the Remy ID Admin UI (`/admin/apps`) or with the `remy-id` CLI:

```sh
remy-id admin clients register \
  --name "My App" \
  --application-type native \
  --client-id my-app-native \
  --redirect-uris "com.example.myapp:/oauth/callback"
```

Native clients are public (no secret, PKCE `S256` required). Add `--first-party` only for apps you operate yourself.

---

## 2. Sign in on iOS & Android (`@joeblew999/remy-id-client/capacitor`)

Uses `ASWebAuthenticationSession` on iOS, Auth Tab / Custom Tab on Android, native Sign in with Apple (Face ID) when enabled, and stores only the refresh token in iOS Keychain / Android Keystore (access tokens stay in memory).

```ts
import { createRemyId } from "@joeblew999/remy-id-client/capacitor";

export const auth = createRemyId({
  issuer: "https://remy-id.ubuntusoftware.net/api/auth",
  clientId: "my-app-native",
  redirectUri: "com.example.myapp:/oauth/callback",
  resource: "api://my-app", // requests a JWT access token your API can verify locally
});

const session = await auth.signIn();
const accessToken = await auth.getAccessToken(); // refreshes automatically
await auth.signOut();
```

- **iOS:** enable the _Sign in with Apple_ capability on your App ID and register your bundle ID in `/admin/apps`.
- **Android:** register your redirect scheme's intent filter in `AndroidManifest.xml`.

---

## 3. Verify access tokens in your API (`@joeblew999/remy-id-client/verify`)

Works on **Cloudflare Workers, Node 20+, Deno, and Bun** using WebCrypto Ed25519 — zero runtime dependencies, zero calls to Remy ID per request.

```ts
import { createAccessTokenVerifier, hasScope } from "@joeblew999/remy-id-client/verify";

const verifier = createAccessTokenVerifier({
  issuer: "https://remy-id.ubuntusoftware.net/api/auth",
  audience: "api://my-app",
});

// Per request: rejects with RemyIdError ("access_token" -> 401, "network"/"discovery" -> 503)
const claims = await verifier.verify(bearerToken);
const userId = claims.sub; // stable across every Remy app
const canWrite = hasScope(claims, "write");
```

Share one verifier instance per process/Worker: it caches JWKS for 5 minutes, refetches automatically on key rotation (30s cooldown), keeps the last good JWKS during outages, and allows 60s clock skew.

---

## Security guarantees

- OAuth 2.1 public client with PKCE `S256`, `state`, `nonce`, and `iss` validation (RFC 9207).
- Never renders sign-in inside an embedded webview.
- Access tokens require `typ: "at+jwt"`, `alg: "EdDSA"`, exact `iss`, matching `aud`, and valid `exp`/`nbf`/`iat`.
- Refresh-token revocation or replay signs the user out immediately and clears stored credentials; transient network errors preserve the session.

---

## Licence

MIT — see [`LICENSE`](LICENSE).
