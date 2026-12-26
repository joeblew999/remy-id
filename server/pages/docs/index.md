---
title: Remy ID documentation
description: Passwordless OpenID Connect / OAuth 2.1 identity provider on Cloudflare Workers + Void + oRPC, with Capacitor 9 mobile SDK and live demos.
order: 0
nav: Overview
---

# Remy ID documentation

Remy ID answers one question — **who is this person?** — with 6-digit email codes, passkeys, Google, and Apple across 27 languages. Roles, teams, and app data stay in your app's Void D1 database, keyed by `sub`.

**Try it live right now:**

- **Production IdP:** [Sign in](https://remy-id.ubuntusoftware.net/sign-in) · [Health](https://remy-id.ubuntusoftware.net/health) · [OIDC Discovery](https://remy-id.ubuntusoftware.net/.well-known/openid-configuration)
- **Live Reference App (Void + oRPC + D1):** [Production App](https://remy-id-worker.gedw99.workers.dev) · [Staging App](https://remy-id-worker-staging.gedw99.workers.dev)

## Live Mobile & Web Proof (automated Maestro runs)

Every release is verified end-to-end on real iOS Simulator and Android Emulator (`bun run --cwd apps/mobile prove -- --staging --publish`) — signing in, creating D1 notes, surviving restart, registering push devices, checking Capgo OTA, and verifying all native plugins:

<div class="media-grid">
  <figure>
    <img src="https://remy-id-worker.gedw99.workers.dev/media/ios/01-signed-out.png" alt="iOS Sign-in screen" loading="lazy" />
    <figcaption>iOS · Signed out</figcaption>
  </figure>
  <figure>
    <img src="https://remy-id-worker.gedw99.workers.dev/media/ios/04-note-saved.png" alt="iOS Notes synced to Void D1" loading="lazy" />
    <figcaption>iOS · Void D1 Notes + QR &amp; GPS</figcaption>
  </figure>
  <figure>
    <img src="https://remy-id-worker.gedw99.workers.dev/media/android/05-device-and-plugins.png" alt="Android Device and Native Plugins" loading="lazy" />
    <figcaption>Android · Push D1 + All 13 Plugins</figcaption>
  </figure>
</div>

<div class="video-grid">
  <figure>
    <video controls playsinline preload="metadata" poster="https://remy-id-worker.gedw99.workers.dev/media/ios/01-signed-out.png">
      <source src="https://remy-id-worker.gedw99.workers.dev/media/ios/flow.mp4" type="video/mp4" />
    </video>
    <figcaption>Full iOS end-to-end proof (H.264 MP4)</figcaption>
  </figure>
  <figure>
    <video controls playsinline preload="metadata" poster="https://remy-id-worker.gedw99.workers.dev/media/android/01-signed-out.png">
      <source src="https://remy-id-worker.gedw99.workers.dev/media/android/flow.mp4" type="video/mp4" />
    </video>
    <figcaption>Full Android end-to-end proof (H.264 MP4)</figcaption>
  </figure>
</div>

## Guides

| What you want to do                                                                | Guide                                        |
| ---------------------------------------------------------------------------------- | -------------------------------------------- |
| Connect a Void + oRPC web app (or any OIDC client) to Remy ID                      | [Add sign-in to your app](/docs/add-sign-in) |
| Build and deploy a Capacitor 9 iOS & Android app with `@joeblew999/remy-id-client` | [Native apps](/docs/native-apps)             |
| Handle user disable, delete, merge, or email change webhooks                       | [Notices to your app](/docs/notices)         |
| Deploy and operate your own Remy ID (5 CLI commands)                               | [Run your own Remy ID](/docs/run-your-own)   |
| Manage apps, users, keys, and audit logs as staff                                  | [Staff guide](/docs/staff-guide)             |
| Review the security model, key rotation, and token rules                           | [Security model](/docs/security)             |
