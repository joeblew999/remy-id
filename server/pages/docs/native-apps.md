---
title: Native apps
description: Capacitor 9 iOS & Android apps with @joeblew999/remy-id-client, wireless Wi-Fi installs, automated Maestro proof, and native Apple/Google token exchange.
order: 2
nav: Native apps
---

# Native apps

Native apps (iOS, Android, desktop) are **public clients** (`none` auth method, PKCE `S256`, no client secret). Never render sign-in inside an embedded WebView — Remy ID opens in `ASWebAuthenticationSession` (iOS) or Auth Tab / Custom Tab (Android).

[[toc]]

## Quick start (Capacitor 9 + Capgo)

Requires **Node.js 24+**, **iOS 16+ (Xcode 27)**, and **Android minSdk 26 / compileSdk 37**.

```ts
import { createRemyId } from "@joeblew999/remy-id-client/capacitor";
import { createRemyRpcClient } from "@joeblew999/remy-id-client/rpc";
import type { AppContract } from "../contract";

export const remyId = createRemyId({
  issuer: "https://id.example.com/api/auth",
  clientId: "my-app-app",
  redirectUri: "com.example.myapp:/oauth/callback",
  resource: "api://my-app",
});

// Exact same typed oRPC contract as your Void web app — automatic Bearer + 401 refresh
export const rpc = createRemyRpcClient<AppContract>({
  origin: "https://my-app.workers.dev",
  auth: remyId,
});
```

## Wireless iPhone install & automated proof

```sh
# Install directly onto your paired iPhone over Wi-Fi (zero Xcode GUI)
bun run --cwd apps/mobile ios:device

# Run full iOS + Android Maestro proof, screenshots & MP4 videos
bun run --cwd apps/mobile prove -- --staging --publish
```

<div class="media-grid">
  <figure>
    <img src="https://remy-id-worker.gedw99.workers.dev/media/ios/03-signed-in.png" alt="iOS Signed In" loading="lazy" />
    <figcaption>iOS · Signed in</figcaption>
  </figure>
  <figure>
    <img src="https://remy-id-worker.gedw99.workers.dev/media/ios/05-device-and-plugins.png" alt="iOS Device and Native Plugins" loading="lazy" />
    <figcaption>iOS · Push D1 + Native Plugins</figcaption>
  </figure>
  <figure>
    <img src="https://remy-id-worker.gedw99.workers.dev/media/android/04-note-saved.png" alt="Android Notes D1" loading="lazy" />
    <figcaption>Android · Void D1 Notes</figcaption>
  </figure>
</div>

## Native Sign in with Apple / Google (RFC 8693 token exchange)

For native Apple Face ID or Google One Tap sheets, exchange the provider credential at `/api/auth/oauth2/token`:

- `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`
- `subject_token_type=https://remy-id.ubuntusoftware.net/token-type/apple-authorization-code` (Apple) or `urn:ietf:params:oauth:token-type:id_token` (Google)
- Pass the raw `nonce` (the provider receives its hex SHA-256), `client_id`, `scope`, and `resource`.

Refresh tokens are stored in iOS Keychain / Android Keystore (`@aparajita/capacitor-secure-storage`); access tokens stay in memory only.
