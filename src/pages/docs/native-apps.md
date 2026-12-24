---
title: Native apps
description: Sign people in from iPhone, Android and desktop apps, with the Remy ID client library or any AppAuth-style library, and native Sign in with Apple through token exchange.
order: 2
nav: Native apps
---

# Native apps

A native app (iPhone, iPad, Android, macOS, Windows, Linux) can't keep a secret, so it signs in as a **public
client**: a client ID, no secret, and PKCE with S256. Everything on [Add sign-in to your app](/docs/add-sign-in)
applies; this page covers what is different.

[[toc]]

## Register the app

Ask the staff of your Remy ID to add your app as a native app. Give them:

- the app's name;
- the iPhone or iPad **bundle ID**, the Android **package name**, or both;
- whether the desktop app signs in through a loopback address;
- whether you want **native Sign in with Apple** on iPhone (below);
- an [events URL](/docs/notices), if your app has a server that should hear about people.

You get a client ID (by default `<app id>-app`) and, if your API checks access tokens itself, a resource
`api://<app id>`. The redirect URIs follow from what you gave:

- `<bundle id or package name, lowercased>:/oauth/callback`
- `http://127.0.0.1/callback` for desktop loopback, where any port matches.

People see a consent screen the first time they sign in to a native app, because another app could claim the same
private-use scheme.

## How sign-in looks

- **Desktop:** Remy ID's page opens in the system browser. The redirect comes back through the app's registered
  scheme, or to a loopback address on `127.0.0.1`.
- **iPhone and iPad:** Remy ID's page opens in the system sign-in sheet (`ASWebAuthenticationSession`).
- **Android:** Remy ID's page opens in an Auth Tab (Chrome 137 and later) or a Custom Tab.

Never show the sign-in page in an embedded web view. Google and Apple refuse sign-in there, and a web view lets the
app read what the person types.

Use `idp_hint=apple` or `idp_hint=google` for a "Sign in with Apple" or "Sign in with Google" button that goes
straight to that provider, and `prompt=login` for "Use another account".

## Any AppAuth-style library

AppAuth for iOS and Android, `react-native-app-auth` and Expo AuthSession all work with these values:

| Setting       | Value                                                |
| ------------- | ---------------------------------------------------- |
| Issuer        | `https://id.example.com/api/auth` (with `/api/auth`) |
| Client ID     | the one staff gave you                               |
| Client secret | none                                                 |
| Redirect URI  | `com.example.notes:/oauth/callback` (your scheme)    |
| Scopes        | `openid profile email offline_access`                |
| PKCE          | S256 (these libraries do it by default)              |

Keep only the refresh token, in the platform's keychain or keystore. Keep access tokens in memory. On sign-out,
revoke the refresh token at the revocation endpoint with your `client_id`, then forget it.

## The Remy ID client library

Remy ID comes with a client library for apps built with Tauri. It does the whole protocol once, so the app supplies
only its IDs:

| Part                       | What it is                                                                                                                                                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remy-id-client` (Rust)    | The core, with no user interface: discovery, PKCE, the code exchange, ID token and `iss` checks against the signing keys, userinfo, refresh with rotation, revocation, the keychain, the token exchange for native Apple, and an access-token verifier for your API. |
| `tauri-plugin-remy-id`     | A Tauri plugin around the core: `sign_in`, `cancel_sign_in`, `current_user`, `access_token`, `sign_out`, on desktop, iPhone and Android.                                                                                                                             |
| `tauri-plugin-remy-id-api` | TypeScript bindings for the plugin, and `createAccessTokenVerifier` for an API written in TypeScript.                                                                                                                                                                |

Today the plugin targets Tauri 3 (alpha). For Tauri 2 or another Rust app, use the core crate directly. The
library is MIT-licensed; its README covers installation, configuration and platform notes.

## Native Sign in with Apple on iPhone

On iPhone, Apple's own sheet (with Face ID) is quicker than a web page. An app added with native Apple sign-in uses
it like this:

1. The app makes a random **nonce** (at least 22 URL-safe characters) and asks Apple's sheet to sign in with the
   **hex SHA-256** of that nonce.
2. Apple returns an authorization code to the app.
3. The app exchanges that code at Remy ID's token endpoint (RFC 8693 token exchange):

   ```text
   POST https://id.example.com/api/auth/oauth2/token
   Content-Type: application/x-www-form-urlencoded

   grant_type=urn:ietf:params:oauth:grant-type:token-exchange
   &client_id=notes-app
   &subject_token=APPLE_AUTHORIZATION_CODE
   &subject_token_type=https://remy-id.ubuntusoftware.net/token-type/apple-authorization-code
   &nonce=RAW_NONCE
   &scope=openid profile email offline_access
   &resource=api://notes
   &name=Ada Lovelace
   ```

   - `subject_token_type` is a fixed name, the same on every Remy ID. Nothing is fetched from it.
   - `nonce` is the raw value. Remy ID checks that Apple's token carries its SHA-256.
   - `resource` is optional, and may only be your app's own.
   - `name` is optional: Apple gives the person's name to the app only the first time.

4. Remy ID redeems the code with Apple, checks the identity token, and answers like an authorization code
   exchange: an access token, a refresh token and an ID token, plus `issued_token_type`. The field
   `remy_identity_created: true` says this sign-in created the person's Remy ID.

Refusals are a 400 with an OAuth error: `unauthorized_client` when the app isn't set up for native Apple,
`invalid_grant` when Apple's code or token doesn't check out (or the nonce doesn't match), `invalid_request` for a
missing or malformed parameter, and `invalid_target` for another app's `resource`.

If discovery's `grant_types_supported` doesn't list `urn:ietf:params:oauth:grant-type:token-exchange`, or the
exchange answers `unauthorized_client`, open Remy ID's page with `idp_hint=apple` instead.

> [!NOTE]
> Apple ties an app's sign-ins to its Apple developer team. Native Apple works only for apps on the same Apple team
> as the Remy ID's Apple key. Apps on another team get Remy ID's page with Sign in with Apple in the sheet instead.
> If you run your own Remy ID, you set it up with your own Apple key.

The same grant takes a Google ID token (`subject_token_type=urn:ietf:params:oauth:token-type:id_token`, with the
same nonce rule) for apps that staff set up with their Google iOS or Android client IDs. The client library doesn't
use it yet: its Google button opens Remy ID's page.
