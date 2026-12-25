# Remy ID clients

The app-side half of Remy ID: one package every Remy app imports to sign people in. An app
supplies only its own ids; the protocol, the keychain, refresh and sign-out are written once here.
Decisions behind it: [`plans/apps-on-remy-id.md`](../plans/apps-on-remy-id.md),
[`plans/native-apps.md`](../plans/native-apps.md), [`plans/mobile-sign-in.md`](../plans/mobile-sign-in.md).

| Part                                            | What it is                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`remy-id-client/`](remy-id-client)             | Rust core, no UI. OIDC discovery, PKCE S256, the public-client code exchange, `iss` (RFC 9207) and id_token checks against Remy ID's JWKS (EdDSA only), userinfo, single-flight refresh with rotation, revocation, the keychain, and the RFC 8693 token exchange for native Apple. `AccessTokenVerifier`: the app's API checks access tokens locally. |
| [`tauri-plugin-remy-id/`](tauri-plugin-remy-id) | Tauri 3 plugin around the core: `sign_in`, `cancel_sign_in`, `current_user`, `access_token`, `sign_out`. Desktop: system browser plus deep link, or loopback. Phones: the system sign-in sheet (Swift and Kotlin parts in `ios/` and `android/`), plus native Sign in with Apple on iPhone.                                                           |
| [`js/`](js)                                     | `tauri-plugin-remy-id-api`, the TypeScript bindings: `createRemyId(invoke)` → `signIn`, `cancelSignIn`, `currentUser`, `accessToken`, `signOut`, typed errors. `/verify`: `createAccessTokenVerifier`, the same access-token check for an API in TypeScript.                                                                                          |
| [`capacitor/`](capacitor)                       | The same sign-in for Capacitor 9 apps on phones; `examples/capacitor-signin/` is a small app that uses it.                                                                                                                                                                                                                                            |
| [`examples/signin/`](examples/signin)           | A small Tauri app that uses all of it, with end-to-end proofs against a local Remy ID.                                                                                                                                                                                                                                                                |

Versions: Tauri `3.0.0-alpha.6` (tauri-build and tauri-plugin `3.0.0-alpha.4`, deep-link and opener
`3.0.0-alpha.3`), reqwest 0.13 with rustls and the ring provider, keyring 3.6. This is the line Remy
Sport is on. Move these together with it.

## How sign-in looks on each platform

|                       | Sign in                                                                                                                                         | "Sign in with Apple"                                                                   | "Sign in with Google"                 | Session kept in                                                     |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------- |
| macOS, Windows, Linux | Remy ID's page in the system browser; the redirect comes back by deep link (bundled app / registered scheme) or else by loopback on `127.0.0.1` | Remy ID's page with `idp_hint=apple`                                                   | Remy ID's page with `idp_hint=google` | Keychain / Credential Manager / Secret Service                      |
| iPhone, iPad          | `ASWebAuthenticationSession` sheet                                                                                                              | Apple's own sheet (Face ID) with `nativeApple: true`, else Remy ID's page in the sheet | Remy ID's page in the sheet           | iOS Keychain                                                        |
| Android               | Auth Tab (Chrome 137+), Custom Tab on older browsers                                                                                            | Remy ID's page in the sheet                                                            | Remy ID's page in the sheet           | SharedPreferences sealed with an Android Keystore key (AES-256-GCM) |

- Only the refresh token is stored, as `{v, issuer, client_id, sub, refresh_token}` under the
  bundle identifier. Access tokens live in memory.
- `signIn({ prompt: "login" })` ("use another account") makes the phone sheet ephemeral, so the
  browser's Remy ID session is not reused.
- A refresh Remy ID refuses (rotation replay, revoked, client gone) means signed out: the stored
  session is deleted. A network error or a 5xx keeps the session.
- Native Google (Credential Manager / Google Sign-In) is not built. The `NativeProviders` seam takes
  it later without changing apps.

## The server side

This folder is what apps install. What it talks to lives in Remy ID's `src/`: sign-in in `src/auth.ts`, discovery in
`src/routes/.well-known/`, keys at `/api/auth/jwks` (`src/lib/keys.ts`), app registration at `POST /api/clients`, and
notices to apps in `src/lib/security-events.ts`. The full map is "What other apps use" in [`../AGENTS.md`](../AGENTS.md).

## Adding Remy ID to an app

**1. Register the app's native client** (staff, once per app; `bun run admin` in this repo):

```sh
bun run admin clients register --name "<App>" --type native --client-id <app>-native \
  --redirect <bundle id, lowercased>:/oauth/callback --redirect http://127.0.0.1/callback
```

Native clients are public: there is no secret, and PKCE is required. Remove one with
`bun run admin clients disable <client id>`, then `bun run admin clients delete <client id> --yes`.

Add `--first-party` only for an app the operator runs itself: only first-party clients receive the `staff` claim
(`bun run admin clients first-party <client id>` marks one later). Every client registered before 2026-12-24 was marked
first party when the flag arrived, so no existing app lost the claim. The library doesn't read `staff`; an app that
does finds it in the ID token's extra claims, and finds it missing for a client that isn't first party.

If the app's own setup script registers its client, staff issue it a **registration credential** instead of handing
it Remy ID's `BETTER_AUTH_SECRET`:

```sh
bun run admin clients issue-credential <client id> --label "<App> setup script"
```

The script sends it as `Authorization: Bearer <credential>` on `POST /api/clients`. (`bun run register:client` is
staff's own tool: it signs with the target's secret through the contract and needs no credential.) It registers or
updates that one client and nothing else; `bun run admin clients revoke-credential <credential id> --yes` stops it. The request and its answers are on
[Add sign-in to your app](../src/pages/docs/add-sign-in.md#register-from-a-setup-script).

**2. Rust dependency** (`src-tauri/Cargo.toml`). The repo is private, so cargo needs your git
credentials. Set `CARGO_NET_GIT_FETCH_WITH_CLI=true` (or `net.git-fetch-with-cli = true` in
`.cargo/config.toml`):

```toml
tauri-plugin-remy-id = { git = "https://github.com/joeblew999/remy-id", tag = "clients-v0.1.0" }
tauri-plugin-deep-link = "3.0.0-alpha.3"
```

Releases are git tags `clients-vX.Y.Z`; none is cut yet.

**3. Register the plugins**, deep link first (Remy ID's plugin listens to it for the redirect):

```rust
tauri::Builder::default()
    .plugin(tauri_plugin_deep_link::init())
    .plugin(tauri_plugin_remy_id::Builder::new().build())
```

**4. `tauri.conf.json`.** `issuer` and `clientId` are required; everything else is optional:

```json
"plugins": {
  "deep-link": {
    "desktop": { "schemes": ["<bundle id, lowercased>"] },
    "mobile": [{ "scheme": ["<bundle id, lowercased>"], "appLink": false }]
  },
  "remy-id": {
    "issuer": "https://remy-id.ubuntusoftware.net",
    "clientId": "<app>-native",
    "resource": "api://<app id>"
  }
}
```

| Field                 | Default                                                                       |
| --------------------- | ----------------------------------------------------------------------------- |
| `redirectUri`         | `<bundle id, lowercased>:/oauth/callback`                                     |
| `loopbackRedirectUri` | `http://127.0.0.1/callback` (registered without a port; any port is accepted) |
| `via`                 | `auto`: deep link where the OS delivers it, else loopback; `sheet` on phones  |
| `scopes`              | `openid profile email offline_access`                                         |
| `keychainService`     | the bundle identifier                                                         |
| `signInTimeoutSecs`   | `600`                                                                         |
| `nativeApple`         | `false`. On iPhone, Apple's own sheet for `signIn({ provider: "apple" })`.    |
| `resource`            | none: opaque access tokens. `api://<app id>`: JWTs your API checks (below).   |

Every field can also be set on the `Builder`. Staging and production config files can point at
different Remy IDs.

**5. Capability** (`src-tauri/capabilities/*.json`): add `"remy-id:default"` and
`"deep-link:default"`. The plugin's native calls (sheet, Apple, Android store) have no permission,
so a page can never call them directly.

**6. TypeScript.** The package is published as a tarball (`bun run client:pack` builds
`clients/js/tauri-plugin-remy-id-api-<version>.tgz`; attach it to the `clients-vX.Y.Z` release and
install it from there):

```ts
import { invoke } from "@tauri-apps/api/core";
import { createRemyId, isSignedOut } from "tauri-plugin-remy-id-api";

const remyId = createRemyId(invoke);
const me = (await remyId.currentUser()) ?? (await remyId.signIn());
const token = await remyId.accessToken(); // send to your API; refreshed when needed
await remyId.signIn({ provider: "apple" }); // Apple's sheet on iPhone with nativeApple, else Remy ID's page
await remyId.signOut(); // revokes at Remy ID, forgets the session here
```

Every call rejects with `RemyIdError`. Branch on its `code`: `cancelled` (the person closed the
page or sheet), `signed_out`, `network`, `browser`, `unsupported`, `config`, `discovery`,
`state_mismatch`, `issuer_mismatch`, `authorization`, `token`, `id_token`, `userinfo`, `storage`,
`access_token` (only from the API-side verifier, below), and `unknown` for anything else. `isSignedOut(error)` is the "show the sign-in button" check.

## Checking access tokens in your API

Set `resource` to the app's resource, `api://<app id>`. `bun run setup app` prints it and
`/admin/apps` shows it; Remy ID creates it when the app is added (an app added before this gets it
from `bun run setup app update <app> --name "<App>"`). Every sign-in and refresh then asks for it,
and the access token is a JWT (RFC 9068) that your API checks itself against Remy ID's JWKS, with
no call to Remy ID per request. Without `resource` the token stays opaque, as before, and only
Remy ID can check it. A web client (server side) gets the same by sending
`resource=api://<app id>` on its authorize and token requests. Only the app's own clients may ask
for its resource; Remy ID refuses others with `invalid_target`.

What the token carries: header `typ: at+jwt`, `alg: EdDSA`, `kid`. Claims: `iss` (Remy ID's
issuer, `https://remy-id.ubuntusoftware.net/api/auth`), `sub` (the person: Remy ID's user id, the
same in every app, so link your records by it), `aud` (your resource, plus Remy ID's userinfo URL
when `openid` was granted), `client_id` and `azp` (which of your app's clients), `scope`, `sid`
(the Remy ID session), `iat`, `exp` (15 minutes) and `jti`. There is no email or name: those come
from userinfo (the id_token carries neither).

Rust (on a server, use the core without the keychain:
`remy-id-client = { git = "https://github.com/joeblew999/remy-id", tag = "clients-vX.Y.Z", default-features = false }`):

```rust
use remy_id_client::{AccessTokenVerifier, Error};

let verifier = AccessTokenVerifier::new("https://remy-id.ubuntusoftware.net", "api://<app id>")?;
// for each request, with the bearer value:
match verifier.verify(bearer).await {
    Ok(claims) => { /* claims.sub, claims.client_id, claims.has_scope("email") */ }
    Err(Error::AccessToken(_)) => { /* 401 */ }
    Err(_) => { /* no JWKS at all (Remy ID unreachable, none kept): 503 */ }
}
```

TypeScript (Cloudflare Workers, Bun, Node 20+, Deno; WebCrypto Ed25519, no dependencies):

```ts
import { createAccessTokenVerifier, hasScope } from "tauri-plugin-remy-id-api/verify";

const verifier = createAccessTokenVerifier({
  issuer: "https://remy-id.ubuntusoftware.net",
  audience: "api://<app id>",
});
// for each request; rejects with a RemyIdError: code "access_token" → 401,
// "network" or "discovery" → 503
const claims = await verifier.verify(bearer);
```

Create one verifier and share it. It finds the JWKS through discovery, keeps it 5 minutes, fetches
it again when a token names a key it doesn't have (Remy ID rotated; at most once every 30 seconds,
so made-up `kid`s can't make it hammer Remy ID), and keeps using the last copy while Remy ID is
down. It allows 60 seconds of clock skew. All three can be changed (`with_jwks_ttl`,
`with_refetch_cooldown`, `with_leeway`; `jwksTtlSeconds`, `refetchCooldownSeconds`,
`leewaySeconds`). Which scopes or clients an endpoint accepts is your API's decision, made on the
claims.

**What local checking can't see.** A JWT stays good until `exp`. After sign-out, a staff disable
or a revoked refresh token, Remy ID refuses the next refresh at once, but a token already issued
still passes local checks for up to 15 minutes plus the 60-second leeway. A signing key Remy ID
revokes stops passing once the verifier fetches the JWKS again: within 5 minutes by default.
Where that gap matters (deleting data, payments), ask Remy ID live: userinfo with the token
(refused as soon as its `sid` session has ended), or introspection by the app's web client
(`POST /api/auth/oauth2/introspect` with its secret). Identity notices (RFC 8417) reach the app's
server when a person is disabled or deleted. Revoking a JWT access token at `/oauth2/revoke` is
refused (`unsupported_token_type`); sign-out revokes the refresh token, which is what ends the
session.

## Platform notes

- **macOS**: deep links reach only a bundled `.app`. `tauri dev` uses loopback by itself.
- **Windows / Linux**: a deep link starts a second copy of the app. Add `tauri-plugin-single-instance`
  with its `deep-link` feature so the redirect reaches the running one. Without it, use
  `via: "loopback"`.
- **Linux**: the keychain is Secret Service (GNOME Keyring / KWallet), and building needs libdbus
  headers. Build without the `keyring` feature and pass `Builder::token_store` to keep it elsewhere.
- **iPhone**: `nativeApple: true` adds the `com.apple.developer.applesignin` entitlement at build
  time (and removes it again when it is turned off). The App ID needs the Sign in with Apple
  capability in the Apple Developer account. Native Apple also needs Remy ID's token-exchange grant
  on the app's client, which `bun run setup app add <app> --ios <bundle id>` switches on. Where
  discovery doesn't list the grant, the button opens Remy ID's page instead, so turning it on early
  breaks nothing.
- **Android**: the session key lives in the Keystore. A restored backup cannot decrypt it, so after
  a device move the person signs in again. The redirect scheme's intent filter comes from
  `plugins.deep-link.mobile`.
- **iOS project setup**: Tauri CLI 3.0.0-alpha.6 runs `pod install` during `tauri ios init` and may
  `brew install` CocoaPods and libimobiledevice. Nothing here uses pods. `bun run client:ios` shows
  the workaround (a no-op `pod` during init).

## Security

- Public client with PKCE S256 and `state`. The id_token's `iss`, `aud`, `exp`, `nonce` and
  signature are checked against Remy ID's discovery and JWKS. The `iss` on the redirect is checked
  (RFC 9207).
- Redirects: private-use scheme or `127.0.0.1` loopback only. No embedded webview ever shows the
  sign-in page.
- Native Apple: a fresh nonce per sign-in. Apple gets its SHA-256, Remy ID gets the raw value and
  checks both. Apple's authorization code is exchanged at Remy ID, never kept.
- Access tokens for the app's API (with `resource`): `typ` must be `at+jwt` (an id_token can't pass
  as one), EdDSA only, `iss` exact, `aud` must hold the app's resource, `exp`/`nbf`/`iat` with
  60 seconds of leeway, signed by a key in the current JWKS.
- Tokens and nonces are redacted from `Debug` output and logs.

## Scripts (from the repo root)

| Script                                                     | What it does                                                                                                                                                                                                                                                |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run client:check`                                     | `cargo fmt --check`, clippy `-D warnings`, the TS typecheck, and `client:test`                                                                                                                                                                              |
| `bun run client:test`                                      | Rust tests (core and plugin, against a mock Remy ID) and the TS tests                                                                                                                                                                                       |
| `bun run client:check:mobile`                              | clippy for `aarch64-apple-ios-sim` and `aarch64-linux-android` (Swift is compiled by the iOS build)                                                                                                                                                         |
| `bun run client:example`                                   | builds the example `.app` (macOS)                                                                                                                                                                                                                           |
| `bun run client:prove`                                     | desktop end to end against the local Remy ID (`bun run dev`): deep-link sign-in, refresh, restart restore, rotation replay refused, sign-out, loopback with `idp_hint`, native Apple through the token exchange (fake Apple). Adds and removes its own app. |
| `bun run client:android`                                   | builds the example APK                                                                                                                                                                                                                                      |
| `bun run client:prove:android`                             | Android end to end on an emulator (`--avd <name>` boots one, `--skip-build`): Auth Tab sign-in, refresh, restore, sign-out, the Apple button, cancel                                                                                                        |
| `bun run client:ios`                                       | builds the example for the iOS simulator; `--run <device>` installs it and opens the sign-in sheet                                                                                                                                                          |
| `bun run client:capacitor:ios`, `client:capacitor:android` | builds the Capacitor example and opens it on a simulator or emulator, registered with the local Remy ID                                                                                                                                                     |
| `bun run client:capacitor:prove`                           | the Capacitor example end to end on every running simulator and emulator: sign-in, refresh, restore, sign-out, the plugins, cancel                                                                                                                          |
| `bun run client:pack`                                      | the TS tarball                                                                                                                                                                                                                                              |

`bun run check` covers the TS parts (lint and format, typecheck, `clients/js` tests). The Rust side
stays in `client:check`, because it needs cargo and a full Tauri build.

## Not built yet

- **Native Google** on phones (the seam is there).
- **A native Apple run** on a device needs the paid Apple team.

## Licence

MIT — see [LICENSE](LICENSE).
