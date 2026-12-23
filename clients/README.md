# Remy ID clients

The app-side half of Remy ID: one package every Remy app imports to sign people in. An app
supplies only its own ids; the protocol, the keychain, refresh and sign-out are written once here.
Decisions behind it: [`plans/apps-on-remy-id.md`](../plans/apps-on-remy-id.md),
[`plans/native-apps.md`](../plans/native-apps.md), [`plans/mobile-sign-in.md`](../plans/mobile-sign-in.md).

| Part                                            | What it is                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`remy-id-client/`](remy-id-client)             | Rust core, no UI. OIDC discovery, PKCE S256, the public-client code exchange, `iss` (RFC 9207) and id_token checks against Remy ID's JWKS (EdDSA only), userinfo, single-flight refresh with rotation, revocation, the keychain, and the RFC 8693 token exchange for native Apple.          |
| [`tauri-plugin-remy-id/`](tauri-plugin-remy-id) | Tauri 3 plugin around the core: `sign_in`, `cancel_sign_in`, `current_user`, `access_token`, `sign_out`. Desktop: system browser plus deep link, or loopback. Phones: the system sign-in sheet (Swift and Kotlin parts in `ios/` and `android/`), plus native Sign in with Apple on iPhone. |
| [`js/`](js)                                     | `tauri-plugin-remy-id-api`, the TypeScript bindings: `createRemyId(invoke)` → `signIn`, `cancelSignIn`, `currentUser`, `accessToken`, `signOut`, typed errors.                                                                                                                              |
| [`examples/signin/`](examples/signin)           | A small Tauri app that uses all of it, with end-to-end proofs against a local Remy ID.                                                                                                                                                                                                      |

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

## Adding Remy ID to an app

**1. Register the app's native client** (staff, once per app; `bun run admin` in this repo):

```sh
bun run admin clients register --name "<App>" --type native --client-id <app>-native \
  --redirect <bundle id, lowercased>:/oauth/callback --redirect http://127.0.0.1/callback
```

Native clients are public: there is no secret, and PKCE is required. Remove one with
`bun run admin clients disable <client id>`, then `bun run admin clients delete <client id> --yes`.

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
    "clientId": "<app>-native"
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
and `unknown` for anything else. `isSignedOut(error)` is the "show the sign-in button" check.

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
- Tokens and nonces are redacted from `Debug` output and logs.

## Scripts (from the repo root)

| Script                         | What it does                                                                                                                                                                                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run client:check`         | `cargo fmt --check`, clippy `-D warnings`, the TS typecheck, and `client:test`                                                                                                                                                                              |
| `bun run client:test`          | Rust tests (core and plugin, against a mock Remy ID) and the TS tests                                                                                                                                                                                       |
| `bun run client:check:mobile`  | clippy for `aarch64-apple-ios-sim` and `aarch64-linux-android` (Swift is compiled by the iOS build)                                                                                                                                                         |
| `bun run client:example`       | builds the example `.app` (macOS)                                                                                                                                                                                                                           |
| `bun run client:prove`         | desktop end to end against the local Remy ID (`bun run dev`): deep-link sign-in, refresh, restart restore, rotation replay refused, sign-out, loopback with `idp_hint`, native Apple through the token exchange (fake Apple). Adds and removes its own app. |
| `bun run client:android`       | builds the example APK                                                                                                                                                                                                                                      |
| `bun run client:prove:android` | Android end to end on an emulator (`--avd <name>` boots one, `--skip-build`): Auth Tab sign-in, refresh, restore, sign-out, the Apple button, cancel                                                                                                        |
| `bun run client:ios`           | builds the example for the iOS simulator; `--run <device>` installs it and opens the sign-in sheet                                                                                                                                                          |
| `bun run client:pack`          | the TS tarball                                                                                                                                                                                                                                              |

`bun run check` covers the TS parts (lint and format, typecheck, `clients/js` tests). The Rust side
stays in `client:check`, because it needs cargo and a full Tauri build.

## Not built yet

- **Native Google** on phones (the seam is there).
- **A native Apple run** on a device needs the paid Apple team.

## Licence

MIT — see [LICENSE](LICENSE).
