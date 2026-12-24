# Phones sign in with Apple and Google through Remy ID

Status: **building** — the owner said yes 2026-12-23 to building the rest, with the default "system sign-in sheet everywhere plus native Apple on iPhone". Built and deployed 2026-12-23 (proven against fake Apple and Google, not yet real Apple): the token-exchange grant, the "add app" item (`apps.*`: CLI `bun run setup app`, `/admin/apps`, MCP), `apple_grant`, and the `provider_revocation` retry for a failed Apple revoke; `bun run prove:exchange` and `bun run client:prove` (native-apple phase) prove it locally. Built and deployed 2026-12-23: account linking ("One person, several sign-in methods": `account.methods.*`, `account.email.use`, staff `users.merge`, the `identity-merged` event, `remy_identity_created`/`isNew`), proven against fake Google and Apple with a headless browser. Left: the day-7 Apple checklist (real Apple's answers, the per-app App IDs once the owner picks the ids), the phone runs (G2/G3; native Google stays off for now), G4 (Google per app), Remy Sport.

The phone part of [apps-on-remy-id.md](apps-on-remy-id.md). It builds on [native-apps.md](native-apps.md), where a
public client with PKCE was proven with a real Tauri 3.0.0-alpha.6 app (custom-scheme deep link and loopback). Remy ID
stays the only service that talks to Apple and Google; every app gets the same shared client from `clients/`.
Researched and prototyped 2026-12-23. Nothing in Remy Sport, production, or the Apple and Google consoles changed.

## The decision

| Sign-in method                              | iPhone / iPad                                                                             | Android                                                                                           |
| ------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **Apple**                                   | **Native** sign-in sheet (AuthenticationServices, Face ID), then the token-exchange grant | System sheet (Auth Tab / Custom Tab) on Remy ID's web Apple sign-in, opened with `idp_hint=apple` |
| **Google**                                  | System sheet (ASWebAuthenticationSession) on Remy ID, opened with `idp_hint=google`       | **Native** Credential Manager account sheet, then the token-exchange grant                        |
| Email code, and anything Remy ID adds later | System sheet                                                                              | System sheet                                                                                      |

Both paths, then: the **system sheet** to Remy ID's `/oauth2/authorize` (path A) is the base in every app, and
**native buttons** with token exchange (path B) are used exactly where they buy something.

- **Apple on iPhone must be native.** Guideline 4.8 (guidelines of 2026-10-16) applies because Remy ID offers Google:
  an app using a social login "must also offer as an equivalent option another login service". Sign in with Apple
  meets it (Apple's own rejection text says so), and the exemption for "your company's own account setup and
  sign-in systems" needs the app to use them _exclusively_, which a Google button breaks. Apple's web flow inside a
  browser sheet is risky: an Okta app was rejected for it (2022, okta-oidc-ios#348). An Apple DTS engineer wrote in
  2024 that to avoid double Face ID prompts and a stuck web page you "must use the native API via the Authentication
  Services framework" (forums thread 762420). A device without an Apple Account signed in also gets Apple's web
  password form.
- **Google on Android should be native.** Credential Manager is the only Google path that is really native: the
  account sheet, no browser.
- **Apple on Android has to be web.** Apple has no Android SDK, and its own guidance for Android is the web flow
  redirecting back to the app.
- **Google on iPhone gains nothing from a native button.** GoogleSignIn-iOS 10.1.0 itself opens
  ASWebAuthenticationSession on accounts.google.com (through AppAuth). The sheet with `idp_hint=google` shows the same
  Google page with one redirect more, and needs no Google iOS OAuth client and no token exchange. The grant still
  accepts Google iOS tokens, and the app item has an optional Google iOS client, if the owner wants a direct button
  later.
- **Order (owner, 2026-12-23):** every app id is still undecided. `net.ubuntusoftware.remysport` is **not final**,
  because the brand and domain aren't settled. So:
  - **No per-app registration with Apple or Google yet:** no Google Android/iOS clients and no Apple App IDs.
  - Everything is built and tested now with a **placeholder app id**, against a **fake Google and a fake Apple**.
  - Google native comes first, proven against the fake Google.
  - Real registration happens once the owner picks the ids: Google straight away, Apple with the day-7 checklist.
  - The "add app" item makes changing an id cheap.

## How it fits

```
 Remy app (Tauri)                                  Remy ID (Cloudflare)                       Apple / Google
 ┌───────────────────────────────┐   sheet        ┌──────────────────────────────────┐
 │ page ── @remy/id-client (TS) ─┼─ authSession ─►│ /api/auth/oauth2/authorize        │── web flow ──► Apple, Google
 │           │ invoke             │  (PKCE, state, │   /sign-in (email code, idp_hint) │◄─────────────
 │ Rust core (clients/)          │   idp_hint)    │                                   │
 │  verifier, raw nonce, tokens  │◄─ redirect ────┤   <bundle id>:/oauth/callback     │
 │  keychain                     │                │                                   │
 │           │ run_mobile_plugin │   native       │ /api/auth/oauth2/token            │
 │ Swift: ASWebAuthentication-   │  ID token or   │   authorization_code (sheet)      │
 │   Session, Sign in with Apple │  Apple code    │   refresh_token                   │
 │ Kotlin: Auth Tab, Credential  ├───────────────►│   token-exchange (new) ───────────┼── redeem code ► Apple /auth/token
 │   Manager (Google)            │  + raw nonce   │     verify, link user, gates      │◄─ JWKS ─────── Apple, Google
 └───────────────────────────────┘◄─ Remy ID ─────┤   apps registry (D1, "add app")   │
                                    access, refresh│ /api/auth/apple/notifications ◄───┼── Apple server-to-server
                                    and id_token   │ identity delete ── revoke ────────┼─► Apple /auth/revoke
                                                   └──────────────────────────────────┘
```

After either path the app holds the same Remy ID tokens: access token (1 hour), rotating refresh token (30 days, in
the keychain), and an id_token whose `aud` is its client id. Everything after sign-in (refresh, revoke, Remy Sport's
bridge into its webview cookie) is exactly as in [native-apps.md](native-apps.md).

## What the prototypes proved (2026-12-23, session scratchpad, may be gone)

1. **Token exchange on the real Better Auth 1.7.31 + `@better-auth/oauth-provider` 1.7.31**:
   `…/scratchpad/native-signin/server-proto/token-exchange.proto.ts`. It is an extension grant (below) with a fake
   Google and a fake Apple (own key pairs, plus JWKS, `/auth/token` and `/auth/revoke` answered by a fetch mock).
   All 29 checks pass, with Better Auth's own id-token path both open and closed (`CLOSE=1`).
   - Discovery advertises the grant by itself.
   - A Google Android token (aud = web client, azp = Android client) and a Google iOS token both yield Remy ID access,
     refresh and id tokens. The id_token verifies against `/jwks`, with `aud` = the native client.
   - The user and Google account are created by Better Auth's own `handleOAuthUserInfo`, and a session row exists.
   - Refused, each with its own error: replay, missing nonce, wrong nonce, another app's `azp`, a foreign `aud`, an
     Apple token for another bundle id, an unknown Apple code, a client not registered for the grant
     (`unauthorized_client`, from the provider itself), a disabled identity (the session-create hook), and a non-staff
     person on a staff-only client.
   - The Apple code is redeemed at (fake) Apple with `client_id` = bundle id and a client secret minted from the
     `.p8`. The Apple refresh token lands on the account row.
   - A web Apple sign-in and a native one with the same team-scoped `sub` are one Remy ID user.
   - Revoke picks `client_id` from the stored Apple id_token's `aud`.
   - The wizard probe works against the fake: `invalid_grant` with the right key, `invalid_client` with a wrong one.
     **Real Apple differs** (anonymous calls to appleid.apple.com, 2026-12-23, no account): a code that isn't
     Apple-shaped answers `invalid_grant` whatever the secret, even `not-a-jwt`. Only an Apple-shaped unknown code
     (`c<32 hex>.0.abcd.<22 chars>`) makes Apple check the client first. So the probe sends one (`APPLE_PROBE_CODE` in
     `src/lib/apple.ts`); day 7 confirms it with the real key (`bun run setup apple -- --calibrate`).
   - A server-to-server notice verifies.
   - **Finding:** Better Auth's own `POST /api/auth/sign-in/social` with `idToken` accepts a Google token with **no
     nonce** and creates a session (see Security).
2. **iOS, compiled:** a Tauri 3 plugin in Rust and Swift (`…/native-signin/mobile-plugin/`) built for
   `aarch64-apple-ios-sim` with `tauri` 3.0.0-alpha.6 and `tauri-plugin` 3.0.0-alpha.4, through swift-rs, on
   Xcode 27.3. It uses ASWebAuthenticationSession (`.customScheme` on iOS 17.4+, the older initializer before) and
   ASAuthorizationAppleIDProvider. It has not been run in a simulator: that needs an app shell, and native Apple needs
   the team's entitlement (day 7).
3. **Android, compiled:** the same crate builds for `aarch64-linux-android`. The Kotlin compiles with Gradle 9.6.1 and
   AGP 9.3.1: Auth Tab plus Credential Manager. Two findings:
   - `googleid` 1.2.1 is built with Kotlin metadata 2.4.0, so Tauri's template Kotlin Gradle plugin 2.2.10 fails. It
     needs **Kotlin ≥ 2.3** (2.3.21 worked).
   - `AuthTabIntent.AuthenticateUserResultContract()` is package-private. Launch the Auth Tab intent through Tauri's
     own `startActivityForResult` + `@ActivityCallback`, with `AuthTabIntent.EXTRA_REDIRECT_SCHEME`.

## The mobile half of the shared client (`clients/`)

**Our own plugin, Swift and Kotlin; no published plugin fits.** Every sheet, Apple and Google plugin on crates.io is a
Tauri 2 crate (`tauri-plugin-web-auth`, `-auth-session`, `-oauth-session`, `-appauth`, `-sign-in-with-apple`, `-siwa`,
`-sign-in`, `-google-auth`, `-social-auth`), and Remy apps take no Tauri 2 crates. The one Tauri 3 crate,
`tauri-plugin-better-auth` 0.2.0-alpha.8, speaks Better Auth's own `/tauri/authorize` protocol, not OIDC. None uses
Android's Auth Tab. Tauri 2 Swift/Kotlin plugin source compiles unchanged on 3.0.0-alpha.6 (same mobile API), so
reading them is fine; we just don't depend on them.

The Rust core calls the plugin with `run_mobile_plugin_async`. **No capability grants the page these commands**, so the
PKCE verifier, the raw nonce and the refresh token never leave Rust.

| Command (Rust → plugin)                             | iOS                                                                                                                                    | Android                                                                                                                                                                                                                                       | Returns                                                                                                            |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `authSession { url, callbackScheme, ephemeral }`    | `ASWebAuthenticationSession`, `.customScheme(scheme)` on 17.4+, the `callbackURLScheme` initializer before; anchored to the app window | `AuthTabIntent` (androidx.browser 1.9.0, Chrome 137+) through Tauri's `startActivityForResult`. Elsewhere it falls back to a Custom Tab: the redirect arrives through the intent filter (`onNewIntent`) and closing the tab reports cancelled | `{ url }` (the callback), or the error code `cancelled` / `failed`                                                 |
| `appleSignIn { nonceHash }`                         | `ASAuthorizationAppleIDProvider`, scopes full name + email, `request.nonce = nonceHash`                                                | `unsupported`: the core uses `authSession` with `idp_hint=apple`                                                                                                                                                                              | `{ authorizationCode, identityToken, user, email?, givenName?, familyName? }` (name and email only the first time) |
| `googleSignIn { serverClientId, nonceHash, sheet }` | `unsupported`: the core uses `authSession` with `idp_hint=google`                                                                      | Credential Manager: `GetGoogleIdOption` (account sheet, `setFilterByAuthorizedAccounts(false)`) or `GetSignInWithGoogleOption` (button), `setServerClientId(web client)`, `setNonce(nonceHash)`                                               | `{ idToken, email, displayName }`; `no_account` falls back to the sheet                                            |

**iOS**

- Uses only AuthenticationServices: no SDK and no remote Swift package.
- Needs no deep-link plugin for sign-in: the session catches its own callback and hands it to no other app, which
  also answers the scheme-hijack caveat in native-apps.md.
- The app needs the entitlement `com.apple.developer.applesignin = [Default]`, written by the plugin's `build.rs`
  (`tauri_plugin::mobile::update_entitlements`) or by the app's `gen/apple/project.yml`.

**Ephemeral sheet:** off by default.

- Off, the sheet shares Safari's cookies: someone already signed in to Google or Remy ID taps once. iOS shows its
  "wants to use … to sign in" alert each time.
- "Use another account" passes `ephemeral: true` and `prompt=login`.
- Android: `setEphemeralBrowsingEnabled`, where supported.

**Android**

- Dependencies: `androidx.browser:browser:1.9.0`, `androidx.credentials:credentials` and
  `credentials-play-services-auth` 1.6.0, `googleid` 1.2.1, `kotlinx-coroutines-android`, and Kotlin ≥ 2.3 in the
  app's `gen/android` (Remy Sport has 2.2.10).
- The callback scheme needs an intent filter on the main activity for the Custom Tab fallback, from the plugin's
  `build.rs` (`update_android_manifest`).
- On devices without Google Play services, Credential Manager fails, and the core opens the sheet with
  `idp_hint=google`.

**Caveats**

- `tauri-plugin-deep-link` 3.0.0-alpha.3 compiles its `RunEvent::Opened` handler for `cfg(desktop)` only since commit
  93ac4cb5, so `on_open_url` may never fire on iOS. That is unconfirmed on a device. Sign-in doesn't depend on it.
- Tauri 3.0.0-alpha.7 is out (2026-12-13). The crate declares `tauri = "3.0.0-alpha.6"` and avoids alpha.7-only APIs
  (`Invoke.presentingViewController`, `presentingActivity`) until every app has moved.

**Size, from the prototype:** Swift about 170 lines, Kotlin about 150, Rust glue about 100.

**The Rust core's three flows.** All three end with Remy ID tokens: verify the id_token (iss, `aud` = client id, exp),
store the refresh token in the keychain, keep the access token in memory.

1. **Sheet:**
   - Build the authorize URL as in native-apps.md: PKCE S256, `state`, `nonce`, plus `idp_hint=google|apple` when a
     button asked for one.
   - Call `authSession`, check `state` and `iss`.
   - Exchange the code with the verifier and no secret.
2. **Apple native:**
   - `raw` = 32 random bytes in base64url; `nonceHash` = hex(SHA-256(raw)).
   - Call `appleSignIn`.
   - Token exchange with `subject_token = authorizationCode` and the Apple code type, `nonce = raw`, and the name on
     first sign-in.
3. **Google native:** the same, with `googleSignIn`, `subject_token = idToken` and the id_token type.

**TS package (`@remy/id-client`)**

- Exposes `available()`: which methods this platform offers, so the page draws the right buttons.
- Exposes `signIn({ method: "sheet" | "apple" | "google", hint? })`, `refresh()` and `signOut()`.
- Design rule (Apple HIG): the Apple button is no smaller than the Google button.

**Adopting it (every app, Remy Sport first):**

- Add the crate and the TS package by the same git tag of this repo (`clients/`).
- Register the plugin.
- Add the plugin's page permissions to the capability.
- Paste the config that `apps.add` prints: issuer, client id, redirect URI, Google server client id, and which
  methods are on.

## The token-exchange grant (Remy ID)

**Built 2026-12-23** (`src/lib/token-exchange.ts`, tests in `tests/token-exchange.test.ts` on the real
`src/auth.ts`, `bun run prove:exchange` over HTTP against a local Remy ID with `bun run fake:providers`). Where it
differs from the design below:

- **Check 1:** no `skipConsent` requirement. The first-party marker is the "add app" row plus the grant on the
  client, which only `apps.add` / `apps.update` switch on (staff, `apps:write`). Requiring `skipConsent` as well
  would have made every app client skip consent on the web too, for no extra proof.
- **Check 7:** redemption rows are pruned when a new one is claimed (`claimRedemption`), and `apps.remove` /
  `clients.delete` drop a client's rows; no cron.
- **Check 12:** the `/oauth2/token` limit is Better Auth's global 30 a minute per address (there is no 20-a-minute
  rule).
- **Local dev:** `bun run fake:providers` (fake Apple and Google on 127.0.0.1, `cli/fake-providers.ts`) registers
  itself in the local D1 (`runtime_setting` `dev.fake_providers`); the grant, deletion's Apple revoke and `apps.check`
  use it only when the request is to localhost (`src/lib/dev-providers.ts`). `setup.status` reports the row as a
  problem anywhere else.

**Where it lives**

- A grant on the existing `POST /api/auth/oauth2/token`, so it is a protocol endpoint outside the contract, like
  `authorization_code`.
- It is registered through `@better-auth/oauth-provider`'s documented extension API:
  `oauthProvider({ extensions: [tokenExchange] })` with `grants: { "urn:ietf:params:oauth:grant-type:token-exchange":
  handler }`. The handler gets `provider.authenticateClient()` and `provider.issueTokens()`. Code goes in
  `src/lib/token-exchange.ts`.
- No fork and no hook trick.
- Better Auth ships no RFC 8693 yet (issue better-auth#8023, open). The type docs of the extension API name token
  exchange as its intended use.
- Its configuration (which apps, which audiences) comes only from the "add app" item, never from `src/auth.ts`.

**Request** (form-encoded, as RFC 8693 §2.1; precedent: Auth0's native social token exchange):

| Parameter                             | Value                                                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `grant_type`                          | `urn:ietf:params:oauth:grant-type:token-exchange`                                                                                                                               |
| `client_id`                           | the app's native client (public, no secret)                                                                                                                                     |
| `subject_token`                       | Google: the ID token. Apple: the native **authorization code**                                                                                                                  |
| `subject_token_type`                  | `urn:ietf:params:oauth:token-type:id_token` (Google) or `https://remy-id.ubuntusoftware.net/token-type/apple-authorization-code` (Apple). A type is a name, not a URL to fetch. |
| `nonce`                               | the raw nonce. Required; a Remy ID extension parameter, as RFC 6749 §8.2 allows                                                                                                 |
| `scope`                               | optional; must be within the client's scopes (default: the client's scopes); `offline_access` for a refresh token                                                               |
| `name`                                | optional; the name Apple gives only on the first sign-in                                                                                                                        |
| `requested_token_type`                | optional; only `urn:ietf:params:oauth:token-type:access_token`                                                                                                                  |
| `audience`, `resource`, `actor_token` | refused (`invalid_target` / `invalid_request`)                                                                                                                                  |

**Why the Apple subject is the code, not the identity token:**

- Revoking on account deletion needs an Apple refresh or access token. Apple's TN3194 says an identity token is not
  enough, and only a code exchange gives one.
- Remy ID also receives the id_token straight from Apple over TLS.
- Apple identity tokens as the subject are refused.

**Checks, in order (each refusal is a 400 with the code shown):**

1. **Client** (`provider.authenticateClient({ requireCredentials: false, scopes })`):
   - It exists and is enabled.
   - The grant is in its `grantTypes`, else `unauthorized_client`.
   - Its scopes cover the request, else `invalid_scope`.
   - It is public and native (`token_endpoint_auth_method: none`) and first party (`skipConsent`), else
     `unauthorized_client`.
2. **App row:** an "add app" row exists for the client with this provider switched on, else `unauthorized_client`.
3. **Parameters:** all present, and the nonce is at least 128 bits, else `invalid_request`.
4. **Apple only, redeem the code** at `https://appleid.apple.com/auth/token`:
   - `client_id` = the app's bundle id, `grant_type=authorization_code`, no `redirect_uri`.
   - `client_secret` = an ES256 JWT minted from the `.p8`: `iss` team id, `sub` bundle id, `aud`
     `https://appleid.apple.com`, a 5-minute `exp`, header `kid`.
   - Codes are single-use and live 5 minutes. An Apple error gives `invalid_grant`.
5. **Verify the ID token** with the provider's JWKS (Better Auth's `socialProviders[].idToken.jwks`). Any failure is
   `invalid_grant`.
   - `iss`, and the algorithm from config (RS256).
   - `aud` must be one of **this app's** audiences: Apple, its bundle ids; Google, Remy ID's web client id (plus its
     Google iOS client, if it has one).
   - `exp` and `iat` with 30 s skew, and a maximum age of 10 minutes.
   - Google: `azp` must be one of this app's Google client ids. Every Android app's tokens carry the shared web client
     as `aud`, so only `azp` says which app asked. `email_verified` must be true.
6. **Nonce:** `claims.nonce == hex(SHA-256(raw))` for both providers.
   - The app sends the hash to Apple and Google, and Google copies it verbatim.
   - Unlike Better Auth's `exact-or-sha256`, a raw nonce in the token is refused: anyone reading the token sees it.
7. **Single use:** key = SHA-256(`iss|sub|nonce`) in D1 `token_exchange_redemption (key PK, clientId, expiresAt)`.
   Seen before gives `invalid_grant`. The 5-minute cron prunes expired rows.
8. **Person:** Better Auth's `handleOAuthUserInfo` (exported from `better-auth/oauth2`), the same function the web
   callback runs.
   - It finds the account by (provider, `sub`), else links by verified email under Better Auth's linking rules, else
     creates the user.
   - It then creates a session, so `databaseHooks.session.create` runs: place labels, and identity-lifecycle's
     `refuseDisabledSession`. A disabled identity gives `invalid_grant` "account_disabled".
   - Apple's refresh token and id_token are stored with the account.
9. **Staff-only:** `enforceStaffOnlyClients` does nothing for this grant (it resolves the person only from codes and
   refresh tokens). The handler checks `client_policy.staffOnly` against `ADMIN_EMAILS` itself, else `access_denied`.
10. **Record the app:** `recordClientUse(userId, clientId)`, so identity notices reach this app. The `/oauth2/token`
    gate can't, because it doesn't know the person before the grant.
11. **Issue:** `provider.issueTokens({ client, scopes, user, sessionId, authTime })` plus `tokenResponse: {
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token" }`. The tokens are the same as from
    `authorization_code`. The id_token has no `sid` unless the client has end-session on, as for every native client.
12. **Audit and limits:** audit `auth.sign_in` or `auth.sign_in_failed`, with target `google-native` or `apple-native`
    and the client id. The existing `/oauth2/token` rate limit (20 a minute) applies.

```json
{
  "access_token": "…",
  "token_type": "Bearer",
  "expires_in": 3600,
  "expires_at": 1798022264,
  "refresh_token": "…",
  "id_token": "eyJ…",
  "scope": "openid profile email offline_access",
  "issued_token_type": "urn:ietf:params:oauth:token-type:access_token"
}
```

**Security**

- **Who may use it:** only native clients registered through "add app" with the grant switched on (per client,
  opt-in). Never web clients or `remy-id-mcp`. RFC 8693 leaves unauthenticated clients to the server. Here the proof
  is the provider's signature plus the raw nonce, plus audience pinning per app and platform, single use, and a
  10-minute age limit.
- **Close Better Auth's own id-token sign-in in the first change.** ✅ Done 2026-12-23 (ships with the next deploy; confirmed locally: `ID_TOKEN_NOT_SUPPORTED`). Set `disableIdTokenSignIn: true` on `google` and
  `apple` in `src/auth.ts`.
  - Today, with Google live, `POST /api/auth/sign-in/social {provider:"google", idToken:{token}}` takes any Google
    token whose `aud` is Remy ID's web client, without a nonce. It creates a session with no Turnstile and no audit:
    `hooks.after` audits only `/callback/*`. The prototype showed this.
  - Android apps on the shared web client would make such tokens common.
  - With the flag the path returns 404, and the grant still works, because it verifies tokens itself (proven).
- **Encrypt provider tokens at rest:** `account: { encryptOAuthTokens: true }`. Google's are plaintext in D1 today.
  A core-secrets reset then makes old Apple refresh tokens unreadable; Apple's fallback for that is in the deletion
  section.
- **Account linking is unchanged from the web.** A Google address that matches an email-code identity links to it.
  An Apple private relay address is a new identity unless the `sub` is already linked.

## The "add app" item (contract, after the scopes build)

**Built 2026-12-23** (`src/contract/apps.ts`, `src/lib/app-registry.ts`, `src/app/routers/apps.ts`; tests in
`tests/apps.test.ts`). Where it differs from the design below:

- **Web:** its own page, `/admin/apps` (list, Check, Add, Remove), linked from an "Apps" section on `/admin/setup`;
  `setup.status` carries an `apps` summary (count, problems) and `bun run doctor` prints one line for it. Apps are
  not rows of `SETUP_ITEMS`: each app is its own add ↔ remove round trip.
- **CLI:** `bun run setup app list|check|add|update|remove` (`cli/setup-app.ts`, flags in `cli/app-args.ts`). It
  has no web-client flags: a web app's client stays `bun run register:client`; the contract's `web` input is there
  for the Web and later use.
- **Selftest:** locally, `bun run setup:selftest` also runs `bun run prove:exchange` (add → token exchange with the
  refusals → delete the person → remove). The identifier swap (`apps.update`) is covered by `tests/apps.test.ts`,
  not the selftest.
- **Removing an app** asks Apple to revoke the `apple_grant` tokens people got through it; a revoke that fails goes
  to the `provider_revocation` retry like a deletion's.

**One item per Remy app**, covering its Remy ID clients and its phone identities. It round-trips: what `apps.add`
creates, `apps.remove` takes away, provider side included, the same from CLI, Web and MCP. Remy ID's own Apple key,
Services ID and Google web client stay in the `apple` and `google` setup items. Names follow
[scopes.md](scopes.md). The area is `apps`, separate from `account.apps` (the launcher tiles).

| Procedure     | Scope         | Kind        | MCP tool               | What it does                                                                                                                                                                                                                                                                                                                               |
| ------------- | ------------- | ----------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps.list`   | `apps:read`   | read        | `apps_list` (default)  | Every app with its clients, platforms, the audiences derived from them, and the state of each piece (Remy ID side, and the probes below).                                                                                                                                                                                                  |
| `apps.check`  | `apps:read`   | read        | `apps_check` (default) | Runs the probes for one app. Also feeds `setup.status` rows.                                                                                                                                                                                                                                                                               |
| `apps.add`    | `apps:write`  | write       | never                  | Creates or updates (idempotent, by `id`) the app row, its native client, the grant, the derived redirect URIs, and its web client if asked (through the same code as `clients.register`). Returns the guide for the console steps left and the config for `clients/`.                                                                      |
| `apps.update` | `apps:write`  | write       | never                  | Changes platforms, Google client ids, certificate fingerprints, and which methods are on.                                                                                                                                                                                                                                                  |
| `apps.remove` | `apps:remove` | destructive | `apps_remove` (opt-in) | Refused until the app's clients are disabled (`clients.update`; D12: disable is the switch, delete is the cleanup). Then it returns the removal guide (delete the Google Android/iOS clients; untick Sign in with Apple on the App ID), deletes its clients (tokens and consents with them), its rows and its redemption rows, and audits. |

**`apps.add` input:**

```ts
{
  id: "remy-sport",                        // lowercase key, also the default client id stem
  name: "Remy Sport",
  web?: { clientId?: string; redirectUris: string[]; logoutRedirectUris?: string[]; eventsUri?: string },
  native?: {
    clientId?: string,                     // default `${id}-app`
    eventsUri?: string,
    ios?: { bundleId: string; apple: boolean; googleIosClientId?: string },
    android?: { packageName: string; googleClientIds: string[]; certSha1s: string[] }, // debug, upload, Play signing
    desktop?: { loopback: boolean },
  },
}
```

**Derived, never typed in:**

- Native redirect URIs: `<bundleId>:/oauth/callback`, plus `<packageName>:/oauth/callback` if it differs, plus
  `http://127.0.0.1/callback` for desktop.
- Grants: `authorization_code` and `refresh_token`, plus token-exchange when Apple or a Google client id is on.
- Apple audiences: `[bundleId]`.
- Google audiences: `[GOOGLE_CLIENT_ID]` (Remy ID's web client, from the Worker env) plus the iOS client, if any.
- Google `azp` list: the Android client ids plus the iOS client, if any.

**Data (D1):** `app (id PK, name, webClientId, nativeClientId, createdAt, updatedAt)` and `app_platform (appId,
platform 'ios'|'android', identifier UNIQUE, apple 0/1, googleClientIds JSON, certSha1s JSON; PK appId+platform)`.

- A bundle id or package belongs to one app only. The inventory found `champs-circuit` bundling under
  `net.ubuntusoftware.remysport` too.
- `clients.delete` also removes a client's `app` references.

**Changing an app's id is cheap, because no app id is final yet.** The app key (`remy-sport`) and the Remy ID client
ids are Remy-side names, independent of the bundle id and package.

- **Full reset:** `apps.remove` then `apps.add` with the new ids. Its guide lists the Google clients and the Apple App
  ID to delete for the old id and to create for the new one. People signed in to the old client sign in again.
- **Cheaper variant:** `apps.update` replaces a platform's identifier but keeps the clients and their tokens. It
  changes the derived redirect URI and audiences, and hands back the same provider guide.
- Both are covered by the selftest.

**Probes (`apps.check`):**

- **Apple, per bundle id** (built: `probeAppleBundleId` in `src/lib/apple.ts`, run by `apps.check`, `bun run doctor`
  and `setup.status` for every bundle id with Apple on in the "add app" registry): `POST https://appleid.apple.com/auth/token` with `client_id` =
  bundle id, a minted secret, no `redirect_uri`, and an **Apple-shaped** unknown code (a made-up `code=probe` gets
  `invalid_grant` from real Apple whatever the secret).
  - `invalid_grant` (reported as `valid`) means the team, key and grouping fit.
  - `invalid_client` means they don't: Sign in with Apple is off, the App ID is grouped elsewhere, or the key is wrong.
  - Shown against the fake Apple. Real Apple's answers get checked on day 7.
- **Google:** an Android client's SHA-1 can't be probed, because only a signed app proves it. The client id's
  existence could be probed through Google's authorize error page (`deleted_client` / `invalid_client` vs. a sign-in
  page), but for Android-type clients that is **unverified**: check in step G2. Built so far: `apps.check` says "not
  probed" for Google client ids (native Google is off for now).
- **Remy ID side:** the client exists, is enabled, has the grant, and its redirect URIs match the platforms.

**Surfaces:**

- CLI: `bun run setup app add remy-sport --name "Remy Sport" --ios net.ubuntusoftware.remysport --apple --android
  net.ubuntusoftware.remysport --google-android <client id> --sha1 <fingerprint>…`, plus `bun run setup app
  check|remove|list`. It walks the guide and opens each console page, like `setup google`.
- Web: an "Apps" section on `/admin/setup` with Add, Check and Remove.
- MCP: as in the table.
- `bun run setup:selftest` adds a throwaway app with fake ids, runs the token exchange against the fake providers, then
  removes it and sees everything gone.

## Provider configuration

**Google** (project `remy-id`, the one holding the web client):

- **The web client stays as it is.** It is the `serverClientId` the Android apps pass, so it is the `aud` of their
  tokens.
- **Per app, per signing certificate:** an **Android** OAuth client (package + SHA-1). **On hold until the owner picks
  the app ids.**
  - Certificates: the debug keystore, the upload key, and the Play App Signing key (Play Console → App integrity;
    it differs from the upload key).
  - Each client must sit in the same project as the web client. A package + SHA-1 pair is unique across all Google
    Cloud projects.
  - A missing client shows up in the app as `[28444] Developer console is not set up correctly`.
- **iOS clients are not needed** under this plan.
- **No API exists.** The IAP OAuth Admin API was shut down on 2026-03-19, and `gcloud iam oauth-clients` is for
  Workforce Identity Federation only. Firebase's `androidApps.sha.create` makes a client only as an undocumented side
  effect. So: a guided browser step, the client id pasted back, then the probe.
- **Expected and unconfirmed:** the Credential Manager sheet names the project's app ("Remy ID") in every Remy app.

**Apple** (only on the new organisation team; nothing hardcodes the team id or key ids):

- **A dedicated primary App ID** for Remy ID (e.g. `net.ubuntusoftware.remyid`, which ships nothing), with Sign in
  with Apple as primary.
  - Every app's App ID **groups with it**, the Services ID uses it, and the key belongs to it.
  - No app is special, so removing one never breaks the group.
  - At most two keys per primary, which allows rotation: make the second key, switch, revoke the old one.
- **`sub` is team-wide.** It is the same across the Services ID and every App ID of the team (Apple: "the same
  identifier across all of the apps in the development team"). So the web and every app give one Remy ID identity.
  - There are no Sign in with Apple users today, so moving to the org team needs no `transfer_sub` migration.
- **Keep the `.p8` itself, and no stored client secret** (built: `src/lib/apple.ts`).
  - Store `APPLE_CLIENT_ID` (the Services ID), `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY` (one line of
    base64) as Worker secrets and in NodeWarden. The apps' bundle ids come from the "add app" registry
    (`bun run setup app add … --ios <bundle id>`); the interim `APPLE_BUNDLE_IDS` setting is gone.
  - Every client secret is minted in the Worker: ES256, 1 day long, kept in the isolate's memory and renewed after
    12 hours; one key signs for the Services ID and every bundle id. Better Auth accepts its provider config as an
    async function, so the web flow uses a minted secret too. There is no `APPLE_CLIENT_SECRET`, nothing expires
    silently, and the only thing to rotate is the key.
  - Not cached in D1 (`runtime_setting` can be read through the console, exports and MCP; Worker secrets are
    write-only), and signing costs under a millisecond.
- **Server-to-server notifications:** one URL per primary group, `https://remy-id.ubuntusoftware.net/api/auth/apple/notifications`.
  - It is a protocol endpoint (a Better Auth plugin route). The body is `{"payload": "<JWT>"}`.
  - Verify it with Apple's JWKS, `iss`, and `aud`. Read `events` as an object or a JSON string.
  - Event types: `consent-revoked`, `account-delete` (also accepted as `account-deleted`), `email-disabled`,
    `email-enabled`.
  - Built: `src/lib/apple-notifications.ts` (a Better Auth plugin, 404 until Apple is set up). RS256 only, `aud` =
    the Services ID or a bundle id, `iat` at most 5 minutes ahead and 7 days old, and each `jti` once
    (`apple_notice` table in D1). Forged posts get 400 and a log line, not an audit entry.
- **Private relay email:** register the sender's domain and its `cf-bounce.` name under "Sign in with Apple for Email
  Communication": `ubuntusoftware.net` and `cf-bounce.ubuntusoftware.net` today, `remy-id.ubuntusoftware.net` and
  `cf-bounce.remy-id.ubuntusoftware.net` once production's `sender` (`src/lib/deploy-targets.ts`) moves there.
  - Cloudflare Email Sending puts the return path on `cf-bounce.<domain>` and signs DKIM for the From domain.
  - Without both, sign-in codes to `@privaterelay.appleid.com` addresses bounce.
- **Automation:**
  - The App Store Connect API can create bundle ids and switch on `APPLE_ID_AUTH`.
  - Grouping under a primary App ID is not in the API (unverified). Services IDs, return URLs, keys, email sources and
    the notification URL are portal-only.
  - So the Apple side is guided steps plus the token-endpoint probe. Optionally, the wizard can create the bundle id
    by API when given an App Store Connect key.

## Account deletion and Apple revoke

- **Revoke on delete.** When an identity is deleted (`users.delete`, `account.delete`; see
  [identity-lifecycle.md](identity-lifecycle.md)), revoke every Apple refresh token Remy ID holds for the person.
  - The call: `POST https://appleid.apple.com/auth/revoke` with `client_id` = the client the token was issued to, a
    secret minted with that `sub`, `token`, and `token_type_hint=refresh_token`. It answers 200 even if the token is
    already dead.
  - Keep one encrypted refresh token per Apple client id the person used (`apple_grant (userId, appleClientId,
    refreshToken, updatedAt)`): Services ID for web sign-ins, bundle id for each app.
  - The account row keeps only the latest token, and Apple doesn't document whether revoking one client's token
    revokes the others (two forum questions in 2026, unanswered).
- **Order (built 2026-12-23):**
  1. Sign the notices (as today).
  2. Ask Apple inline, before the purge (`revokeAppleForUser` in `src/lib/apple.ts`, registered in
     `src/lib/provider-revokers.ts`): the account row's refresh token (or access token) and every `apple_grant` row,
     each with a secret minted for its client id.
  3. Each token Apple doesn't take goes into `provider_revocation` (encrypted with `BETTER_AUTH_SECRET`, with the
     person's email for the audit), still before the purge.
  4. Purge the identity (its `apple_grant` rows with it).
  5. Each row gets its own message on the `provider-revocations` Void queue (`src/queues/provider-revocations.ts` →
     `retryRevocationMessages` in `src/lib/provider-revocations.ts`), retried with the notices' backoff
     (`RETRY_DELAYS_MS`) for 24 hours; the 5-minute cron (`src/crons/security-events.ts`) re-sends a message a row
     lost, and without a queue retries the rows itself (`retryProviderRevocations`). Success
     deletes the row and audits `provider.revoked`; giving up deletes it and audits `provider.revoke_failed` (with
     TN3194's hint). Staff see pending rows (never the token) in `audit notices` on the Web, CLI and MCP.
  - The same as the design (queue first, send in `waitUntil`) for the person: an Apple outage never blocks a
    deletion, and the revoke still happens. The difference is only that the first attempt is inline, so a working
    Apple gives the deletion's audit entry its "revoked Apple sign-in" at once.
  - Not queued: a deletion while Apple isn't set up on the server (nothing can be minted); the audit entry says so.
- **Why the retry isn't simply the notice queue (checked 2026-12-23).** `security_event_delivery` and its cron
  (`src/crons/security-events.ts`, every 5 minutes, `RETRY_DELAYS_MS`, given up after `DELIVERY_RETRY_HOURS`) carry
  signed notices to apps' events URLs, and `audit notices` lists those rows on the Web, CLI and MCP. A revoke retry
  has to keep the person's encrypted Apple refresh token (and the Apple client id it belongs to) after the purge has
  deleted the `account` row, and send it to Apple with a client secret minted per client id. Putting that secret in
  the notice table would show it beside the notices and mix two senders. So the retry is its own small table,
  `provider_revocation` (provider, Apple client id, encrypted token, attempts, next attempt, last error; deleted on
  success or when given up), run by the same cron with the same backoff and the same 24-hour give-up audit. Built
  with `apple_grant` (2026-12-23).
- **Without a token** (a core-secrets reset, or a failed revoke): TN3194's fallback. Delete the data, tell the person
  to remove Remy under Apple Account → Sign in with Apple, and handle the `consent-revoked` notice.
- **Notices from Apple:**
  - `consent-revoked`: unlink the Apple account, end the sessions it started, audit. The identity stays, and email
    codes still work.
  - `account-delete`: unlink and end its sessions. Per the answer to open question 3, the identity is also
    **disabled** (never deleted) when it has no other way in: its email is a private relay address (it dies with
    the Apple Account), no other provider is linked, and it isn't staff. Staff can enable it again.
  - `email-disabled` / `email-enabled`: audited only.
- **The apps** delete their own data when Remy ID's `account-purged` notice arrives (identity-lifecycle.md). No app
  ever calls Apple.

## One person, several sign-in methods

One person is not one email (remy-sport-on-remy-id.md, "People, roles and children"). The same person may use Google,
Apple (often with "Hide My Email", a `@privaterelay.appleid.com` address) and an email code. Phones make this sharper:
the iPhone button is Apple and the Android button is Google.

**Built and deployed 2026-12-23** (proven against fake Google and Apple). What follows is the design as built;
"Before" is the state it replaced. Code: `src/lib/account-methods.ts` (rules), `src/lib/identity-merge.ts`,
`src/app/account-auth.ts` (the Better Auth port), `src/app/routers/account.ts` and `users.ts`, `/account#methods`,
`/admin/users`. Tests: `tests/account-methods.test.ts` on the real `src/auth.ts`. End to end: a headless Playwright
script against the local Remy ID and `bun run fake:providers` connected Google and Apple (Hide My Email) from
`/account`, hit the link conflict from a second identity, disconnected both (the fake Apple saw the revoke), and merged
two identities from `/admin/users` and from `bun run admin users merge`.

**Where the build departs from the design below, and why:**

- **The Better Auth call is `auth.api.linkSocialAccount`** (the HTTP path is `/link-social`; there is no
  `api.linkSocial`). It binds the OAuth state to the browser with a signed `state` cookie set on its own response, so
  the procedure calls it with `returnHeaders: true` and the `/api/rpc` route forwards those `Set-Cookie` headers with
  `{ url }`. Without them the callback fails `state_mismatch`. Server-side calls are unaffected by `disabledPaths`
  (checked in the installed router), so `/link-social` and `/unlink-account` are disabled over HTTP and the procedures
  still work.
- **Callbacks:** success returns to `/account?connected=<provider>#methods`, errors to
  `/account?link=<provider>&error=…#methods`. The page names the outcome, then drops the query.
- **The link conflict is caught in `user.validateUserInfo`**, which Better Auth's link path calls with
  `action: "link-account"` (sign-in never reaches it with that action). It answers `error=link_conflict` with the
  other identity's address masked (`b…@example.com`) as `error_description`, and audits `account.link_conflict` with
  both emails and ids. `allowDifferentEmails` is read only on that link path, never in `handleOAuthUserInfo`
  (sign-in), so implicit linking is unchanged.
- **Email codes to an Apple relay address count only while that Apple link exists** and Apple hasn't reported
  forwarding off. The design counted only `email-disabled`. Once the Apple link is gone, Remy has left the person's
  Apple settings and the relay can't be relied on. So disconnecting Apple is refused (`relay_needs_apple`) when the
  identity's address is that relay and nothing else gets in. Apple's `email-disabled`/`email-enabled` notifications
  now land in a new table, `apple_relay_off` (migration `20261223131116_wealthy_lightspeed`); deleting or merging an
  identity removes or moves its rows.
- **`account.email.use` and `users.merge` refuse staff addresses** (`ADMIN_EMAILS`): staff access goes by email, so
  switching an address could grant or drop it, and a merge would delete a staff identity. `account.email.use` also
  takes only a verified address that isn't already the identity's.
- **Apple revoke on disconnect:** the link's own refresh token is revoked at Apple. The per-app native tokens
  (`apple_grant`) are revoked and deleted only when it was the identity's only Apple link. A failure queues the revoke
  in `provider_revocation`, as deletion does.
- **The new-identity hint** shows on `/account` while the identity is less than 24 hours old (`newIdentity` in
  `account.methods.list`), once per browser.
- **Fixed on the way:** the social sign-in after-hook audited every successful Google/Apple sign-in as
  `auth.sign_in_failed` (Better Auth ends the callback with a thrown 302), counted Apple's form_post relay leg as a
  second sign-in, and used the route pattern (`:id`) as the audit target.
- **Dev only:** `bun run fake:providers` also answers the web authorize and token endpoints (a plain redirect, not
  Apple's form_post), and `src/lib/dev-social.ts` points Better Auth's Google and Apple at it, only under local
  `void dev` and only while the fake is registered.

**Before** (Better Auth 1.7.31, no `account.accountLinking` in `src/auth.ts`, read in the installed source):

- Signing in with a provider links to an existing identity only when the provider says its email is verified **and**
  it equals that identity's email (`handleOAuthUserInfo`). The token-exchange grant inherits this unchanged (proven in
  the prototype).
- Email-code sign-in creates **no `account` row**. A person who signed up with a code and then linked Google has
  exactly one row, and Better Auth's own `/unlink-account` would refuse it as "the last account", though codes still
  work.
- There is no `/account` screen for any of it.
- Result: a person with an email-code identity who signs in with Apple's relay address gets a **second identity**.
  That is the main source of duplicates.

**Rules:**

- A sign-in method is a linked provider (an `account` row), or **email codes** to the identity's own address. Codes
  count while email codes are on and Apple hasn't reported forwarding off for a relay address (`email-disabled`).
- **Connect** happens only while signed in, from `/account`: on the web, or on a phone inside the sheet.
  - The person proves both sides (this session, and the provider round trip), so the provider's email may differ from
    the identity's.
  - Set `account.accountLinking.allowDifferentEmails: true`. In Better Auth it affects only explicit linking with a
    session (`/link-social` and the link callback), never sign-in.
- **Implicit linking at sign-in stays as it is.** On the web and in the grant, a verified, equal email links. A
  different email creates a new identity.
  - The grant answers `"remy_identity_created": true` (a `tokenResponse` field) on the first sign-in.
  - The shared client returns `{ isNew }`, and the app offers once: "Used Remy before with another sign-in? Connect
    it", opening `/account#methods` in the sheet.
  - After a web sign-up, `/account` shows the same hint.
- **Disconnect** needs a sign-in on this device within 24 hours, as `account.delete` does. It is refused when it would
  leave no way in: there must be another linked provider, or usable email codes.
  - Disconnecting Apple also queues the Apple revoke for that link (as in deletion), so Remy leaves the person's
    Apple Account settings.
- **An Apple relay address is shown as what it is:** "Apple · Hide My Email" with the relay address in small print,
  read from the link's stored Apple id_token (`email`, `is_private_email`).
  - It is kept as the identity's address while it is the only one. Codes to it travel through Apple's relay, which is
    why the email sources must be registered.
  - The person may instead make another linked method's verified address the one Remy uses. That is refused when the
    address belongs to another identity (the "ask staff to merge" case below).
  - Apps learn the new address from userinfo. Apps link people by `sub`, never by email.
- **A provider account already linked to another identity** gets no link. The page says "This Google account is your
  other Remy ID (b…@example.com)", offers to ask staff to merge, and audits `account.link_conflict`.
- **Merging is staff-only** (for now). The person has proved both identities in that conflict, so a self-service merge
  is possible later (open question 10). Every app has to merge its own data, so it starts as a deliberate staff action.

**Contract procedures** (built with the account router in [scopes.md](scopes.md); Better Auth's HTTP `/link-social` and
`/unlink-account` go into `disabledPaths`; the provider callback `/api/auth/callback/<provider>` stays, as a protocol
endpoint):

| Procedure                    | Scope           | What it does                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account.methods.list`       | `account:read`  | `{ email, emailIsRelay, emailCodes: { usable, reason? }, methods: [{ id, provider, label, relayAddress?, linkedAt, canDisconnect, blockedReason? }] }`.                                                                                                                                                                                                  |
| `account.methods.connect`    | `account:write` | `{ provider: "google" \| "apple" }` → `{ url }`: the provider's authorize URL for linking. Built through `AccountAuthPort` = `auth.api.linkSocialAccount` with the caller's headers, `disableRedirect` and `returnHeaders` (its state cookie goes back on the `/api/rpc` response). Errors come back to `/account` as `?error=` and the page names them. |
| `account.methods.disconnect` | `account:write` | `{ methodId }`. Checks fresh sign-in and the last-way-in rule, then deletes the link, queues the Apple revoke if it was Apple, and audits `account.method_disconnected`.                                                                                                                                                                                 |
| `account.email.use`          | `account:write` | `{ methodId }`. Makes that linked method's verified address the identity's address. Refused when it belongs to another identity. Audits, and sends RISC `identifier-changed` to the apps that know the person (the identity-lifecycle pipeline).                                                                                                         |
| `users.merge`                | `users:merge`   | Staff only. Destructive, `bearer: never`, two-step confirm in `/admin/users`; `bun run admin users merge <keep> <merge> --yes`. Details below.                                                                                                                                                                                                           |

**`users.merge`**, which coordinates with [identity-lifecycle.md](identity-lifecycle.md) and is identity-only:

1. Refusals: the same identity twice; and either one disabled, unless staff confirm the merge through the second step.
2. Move the merged identity's provider links to the kept one (Apple links keep their tokens).
3. Revoke all of its sessions and app tokens.
4. Drop its consents. Take the union of `user_client_link`.
5. Delete it, as `purgeIdentity` does, but with no Apple revoke, because its links moved.
6. Every app that knew the merged `sub` gets a Remy ID event
   `https://remy-id.ubuntusoftware.net/secevent/identity-merged` with `subject` = the old `sub` and `into` = the kept
   `sub` (`iss_sub` format). Same signing, queue and retries as the other notices.
   - RISC and Shared Signals have no merge event, hence a Remy ID event.
   - Apps re-point or merge their own user. Remy Sport would join the two people's relations, which is its own rule.
7. Audit `user.merged` with both emails and ids. A merge can't be undone, and the confirm says so.

## Remy Sport, the first app (a proposal; nothing done)

Its bundle id and package (`net.ubuntusoftware.remysport` today) are not final. Until the owner picks them, this runs
only locally with a placeholder id and the fakes.

1. In Remy ID: `bun run setup app add remy-sport …` (web + native, iOS Apple, Android Google).
2. `src-tauri/Cargo.toml`: the `clients/` crate by git tag.
3. `gen/android`: Kotlin Gradle plugin 2.2.10 → ≥ 2.3, and minSdk ≥ 24.
4. `gen/apple`: the entitlement `com.apple.developer.applesignin`, and `DEVELOPMENT_TEAM` once the org team exists
   (finish-line item 17).
5. Capabilities: the client's page permissions.
6. `src/platform/remy-id.ts` (the only place that may import Tauri):
   - iPhone: an Apple button (native) and a Google button (sheet).
   - Android: a Google button (native) and an Apple button (sheet).
   - Both: "Other ways to sign in" (the sheet, email code).
7. The bridge into the webview cookie, as native-apps.md step 7.
8. "Delete account" in the app, per open question 4.
9. Play App Signing's SHA-1 goes into the app item when the Play listing exists (finish-line item 62).
10. Its events receiver handles the two new events: RISC `identifier-changed` (the person switched their Remy ID
    address; read it from userinfo) and Remy ID `identity-merged` (re-point or merge the user for `subject` into the
    one for `into`, by `sub`).

## Build order

Until the owner picks the app ids, every step runs with a **placeholder app id** (for example
`net.example.remy.placeholder`) and **fake providers**.

**The fakes:**

- **In tests:** a fetch mock answering Google's and Apple's JWKS, `/auth/token` and `/auth/revoke`, as the prototype
  does.
- **For a local device run:** a small fake issuer (`bun run fake:providers`, its own key pair). The local Remy ID points
  at it through a dev-only override of the provider JWKS and token URLs.
  - The Worker ignores that override unless it runs under `void dev` on localhost.
  - `bun run doctor` fails if the override is set on the deployed Worker.

**Steps:**

1. **G1 (Remy ID; no contract needed):**
   - Close Better Auth's id-token path.
   - Build the grant (Google id_token) and the D1 tables, with tests on the real `src/auth.ts` (`tests/auth-harness.ts`)
     and the fake Google, porting the prototype's checks.
   - App rows come from the lib function `apps.add` will call. Tests and `prove:native` use it; nothing is edited by
     hand.
2. **G2 (`clients/` mobile half, fake Google):** `authSession` and `googleSignIn` in a throwaway Tauri 3 app with the
   placeholder id, on Remy Sport's Android emulator (Pixel 9 / Android 37), against a local Remy ID through
   `adb reverse`.
   - Real Credential Manager can't produce a token for an unregistered package. So a debug build swaps
     `googleSignIn`'s answer for a token from the fake issuer (same shape: aud = web client, azp = the placeholder
     Android client).
   - Done when the token exchange → Remy ID tokens → refresh → revoke all pass. **This is "Google native, proven
     against a fake Google".** The Credential Manager call itself is compiled (prototype 3) but not run.
3. **G3:** the iOS simulator. The sheet with `idp_hint=google` and the email code against the local Remy ID. Remy ID's
   live Google web client needs no per-app registration, so a real Google account works here.
4. **G4 (once the owner picks the ids; needs a person with a browser):**
   - `bun run setup app add <app> …` with the real ids.
   - Create the Android OAuth client(s) in the `remy-id` project (package + debug/upload SHA-1), then check the probe.
   - Rerun G2 with real Credential Manager on the emulator, with a Google account added. Only now is it **Google
     native for real**.
5. **A (now, against the fake Apple):**
   - Code redemption in the grant, `apple_grant`, the revoke queue. Done 2026-12-23 (`tests/token-exchange.test.ts`,
     `bun run prove:exchange`, and `bun run client:prove`'s native-apple phase: the example app on macOS, its Apple
     sheet answered by the fake Apple).
   - Done (2026-12-23, against the fake Apple, `tests/apple*.test.ts`): client-secret minting and its rotation rule,
     the setup and per-bundle-id probes, revoke on delete, the notifications endpoint, the wizard
     (`bun run setup apple`), doctor and `setup.status`, and remove/restore. The grant reuses the minting.
   - `appleSignIn` is compiled. Running it needs the entitlement (day 7).
6. **Contract (after scopes):** `apps.*`, the CLI wizard, the Web section, MCP tools and the selftest. Done
   2026-12-23 (see "The 'add app' item").
7. **Day 7:** the checklist below. Team-level steps first; the per-app steps wait for the owner's app ids.
8. **Remy Sport** (owner's go): the list above, on dev → staging → production.

## Day-7 Apple checklist

About an hour, once the organisation team exists: a person signed in to Apple Developer as Account Holder or Admin,
and a terminal in this repo. Everything goes on the **new organisation team only**: Apple user ids are team-scoped,
so Sign in with Apple must never be switched on for another team. The server side is built and tested against a
fake Apple; nothing here writes code. `bun run setup apple -- --wizard` walks steps 2 to 5 itself (it opens each page
and copies each value), and `/admin/setup` shows the same steps.

**Team level (Remy ID itself):**

1. **Team ID:** Membership details. It goes in only through step 5 (`APPLE_TEAM_ID`).
2. **Primary App ID** (Identifiers → App IDs → +, type App): Remy ID's own, e.g. `net.ubuntusoftware.remyid` (name per
   open question 9; it ships no app). Tick **Sign in with Apple** → Configure → _Enable as a primary App ID_, and
   set **Server-to-Server Notification Endpoint** to `https://remy-id.ubuntusoftware.net/api/auth/apple/notifications`.
3. **Services ID** (Identifiers → Services IDs → +): description `Remy ID`, an identifier that differs from the App
   ID (e.g. `net.ubuntusoftware.remyid.web`). Tick Sign in with Apple → Configure: primary App ID = step 2; domains
   `remy-id.ubuntusoftware.net` and `remy-id.gedw99.workers.dev`; return URLs
   `https://remy-id.ubuntusoftware.net/api/auth/callback/apple` and
   `https://remy-id.gedw99.workers.dev/api/auth/callback/apple` (`bun run setup apple -- --open` copies each one).
4. **Key** (Keys → +): name `Remy ID OAuth`, Sign in with Apple, primary App ID = step 2. **Download**
   `AuthKey_<KEY_ID>.p8` (Apple allows one download) and note the Key ID.
5. `bun run setup apple -- --wizard`, save step: Team ID, Key ID, the `.p8` path, the Services ID (apps' bundle
   ids are not asked here: step 14). It checks everything locally, prints only the key's thumbprint,
   stores `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY` in NodeWarden and on the Worker,
   and asks Apple. Expected: `sign-in accepted, Apple accepts the client secret` for both return URLs. Then delete
   the downloaded `.p8` (NodeWarden keeps it). There is no client secret to paste or rotate.
6. `bun run setup apple -- --calibrate`: checks the probe's assumptions against real Apple with the real key (an
   Apple-shaped unknown code must say `valid`, i.e. `invalid_grant`; a wrong Key ID must say `invalid_client`). A
   brand-new key can take a few minutes: if the real key says `invalid_client`, wait 10 minutes and run it again; if
   it still does, stop and fix `src/lib/apple.ts`'s probe before relying on `bun run doctor`.
7. `bun run doctor`: the Apple row reads **Ready** with "Apple accepts it" and "same key on the live Worker" (the
   thumbprints match). `bun run smoke` shows `appleEnabled: true`, and `/sign-in` shows Continue with Apple.
8. **Email Communication** (Services → Sign in with Apple for Email Communication → Configure): add
   the sender's domain, its `cf-bounce.` name and the address (production's `sender` in
   `src/lib/deploy-targets.ts`: today `ubuntusoftware.net`, `cf-bounce.ubuntusoftware.net`,
   `remy-id@ubuntusoftware.net`; after the move, the same on `remy-id.ubuntusoftware.net`); wait for the
   SPF/DKIM check to pass. Without it, sign-in codes to `@privaterelay.appleid.com` addresses bounce.

**End to end with a test Apple Account (not the owner's own):**

9. **Web:** `https://remy-id.ubuntusoftware.net/sign-in` → Continue with Apple → choose _Hide My Email_ → lands on
   `/account`. `bun run admin audit list` shows the sign-in.
10. **Notification:** for the test account, appleid.apple.com → Sign-In and Security → Sign in with Apple → Remy ID →
    _Stop using Sign in with Apple_. Within a minute the audit shows `auth.apple_notice` ("stopped using Sign in with
    Apple … unlinked Apple and signed out"). Nothing? Check the endpoint in step 2.
11. **Revoke on delete:** sign in with Apple again (it links again), then `/account` → delete the Remy ID. The audit
    entry for the deletion ends "revoked Apple sign-in", and Remy ID disappears from the test account's Sign in with
    Apple list.
12. `bun run setup:selftest -- --production --only apple`: the Worker secrets are removed and restored from
    NodeWarden (`--keep-provider`: nothing at Apple changes).

**Per app, only once the owner has picked its id** (bundle ids can't be renamed; `net.ubuntusoftware.remysport` is not
final; register the Apple App ID only after the owner has chosen it):

13. App IDs → + → the app's bundle id → Sign in with Apple → _Group with an existing primary App ID_ = step 2.
14. Tell Remy ID: `bun run setup app add <app> --name "<name>" --ios <bundle id>` (Apple is on by default), then
    `bun run setup app check <app>`. It probes the bundle id: `valid` means the key and grouping fit,
    `invalid_client` means Sign in with Apple is off on that App ID or it is grouped elsewhere. `bun run doctor`
    keeps checking it. Also confirm here that the id_token Apple returns for a native code carries the nonce
    hash (the grant refuses it otherwise; the fake Apple does).
15. **Phone:** the app (or the throwaway app, under its real id) with `DEVELOPMENT_TEAM` and the entitlement, on a
    device or TestFlight. Native Apple → token exchange. It must be the same Remy ID user as step 9 (team-scoped
    `sub`).

**Later:**

- **Key rotation** (yearly, or at once if the `.p8` leaked): create a second key (two per primary App ID), run the
  wizard's save step with it, check `bun run doctor`, then revoke the old key. Nothing else changes.
- **Removing Apple:** `bun run setup apple -- --remove` walks the console steps (remove the Services ID, revoke the
  key, untick Sign in with Apple on the primary App ID), waits until Apple refuses the Services ID, then removes the
  values from the Worker and NodeWarden. `/admin/setup` and the `setup_remove` MCP tool give the same steps.

## Risks

- **Tauri 3 is alpha.** alpha.7 is already out, and the deep-link plugin may not fire on iOS. The mobile plugin APIs
  have not changed from Tauri 2, but every app has to move together.
- **Better Auth upgrades.** The grant uses a documented extension API, but it also uses `handleOAuthUserInfo`, whose
  options are internal-shaped. Pin versions and keep the tests. If upstream RFC 8693 (#8023) lands, compare and
  possibly switch.
- **App Review** can still question the web Apple flow on Android (not Apple's store) or an iPad edge case. Native on
  iOS covers the iPhone and iPad.
- **Google:** an Android client per SHA-1. The Play signing SHA-1 exists only once the app is in Play Console.
  Devices without Play services get the sheet.
- **Kotlin ≥ 2.3** in every app's `gen/android`, which Tauri's template doesn't have yet.
- **Single point of failure:** see apps-on-remy-id.md. The grant adds an Apple round trip at Apple sign-in only.
- **Encrypted provider tokens** are lost on a full core-secrets reset (TN3194 fallback).

## Open questions for the owner

Answers so far (2026-12-23):

- **Q8 decided by the owner:** "Remy ID" everywhere — one Google project, one web client ("easy to manage is good").
- **Q1** the owner's rule: "easy to manage is good". So the default becomes the simplest set that passes App Review:
  the system sign-in sheet everywhere, plus native Sign in with Apple on iPhone only (required in practice). No
  native Google on Android for now, so no per-app Google Android clients or signing fingerprints: Google stays one
  web client for every app. Native Google (Android, or iPhone) can be added later; it is purely additive.
- **Q2** default (easy to manage): a dedicated Remy ID primary App ID that every Remy iPhone app groups under, so a
  person consents to Apple once and sees one "Remy ID" entry in their Apple settings; independent of any app id that
  isn't final. Apple, like Google, is set up once (one org team, one Services ID for the web and the sheet, one .p8
  key with automatic secret rotation, one notifications URL, the sender registered for Apple's private email relay);
  the only per-app step is the Sign in with Apple checkbox on each iPhone app's own App ID plus its bundle id in
  Remy ID's "add app".
- **Q3** the owner asked for the safest default: unlink Apple; if that leaves no way to sign in, **disable** (never
  delete) the identity and tell the apps, so staff can recover it. Reversible; change it any time.
- **Q4** waits for the Remy Sport readiness audit ([remy-sport-on-remy-id.md](remy-sport-on-remy-id.md)): the owner
  is rightly worried that Remy Sport's seeding, roles, approvals and other auth pieces aren't mapped yet.

1. Yes to the table at the top: native Apple on iPhone, native Google on Android, the sheet for the rest (Google on
   iPhone too, so no Google iOS clients)?
2. Apple primary App ID: a dedicated `net.ubuntusoftware.remyid` (recommended) or Remy Sport's?
3. Apple says a person deleted their Apple Account: only unlink, or also disable the Remy ID identity when it has no
   other way in (no other linked sign-in and a relay address)?
4. "Delete account" inside an app: delete the whole Remy ID (every app; recommended for the App Store requirement,
   shown as Remy ID's own delete page in the sheet), or only that app's data?
5. The sheet's default: shared cookies (one-tap SSO, with iOS's "wants to use" alert; recommended) or ephemeral?
6. MCP: may an agent remove apps (`apps:remove` opt-in, recommended) or never?
7. Encrypt provider tokens at rest (recommended), accepting the core-secrets-reset caveat?
8. Every app's Google sheet says "Remy ID". Fine (it is the account), or does each app want its own name? That would
   need a Google project per app and breaks "one web client".
9. The final ids: each app's bundle id and package (Remy Sport's `net.ubuntusoftware.remysport` is not final), and the
   name of Remy ID's Apple primary App ID (`net.ubuntusoftware.remyid` is only an example). Every per-app Google and
   Apple registration waits for these.
10. Merging duplicates: staff-only at first (recommended), or later self-service when the person proves both
    identities in a connect conflict? And is a Remy ID `identity-merged` event, which every app must handle, acceptable?

## Sources (read 2026-12-23)

- **Apple:**
  - App Review Guidelines 4.8 and 5.1.1(v): <https://developer.apple.com/app-store/review/guidelines/>
  - TN3194: <https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple>
  - Revoke tokens: <https://developer.apple.com/documentation/signinwithapplerestapi/revoke-tokens>
  - Generate and validate tokens: <https://developer.apple.com/documentation/signinwithapplerestapi/generate-and-validate-tokens>
  - Client secret: <https://developer.apple.com/documentation/accountorganizationaldatasharing/creating-a-client-secret>
  - Grouping: <https://developer.apple.com/help/account/configure-app-capabilities/group-apps-for-sign-in-with-apple>
  - Notifications: <https://developer.apple.com/documentation/signinwithapple/processing-changes-for-sign-in-with-apple-accounts>
  - Private relay: <https://developer.apple.com/help/account/configure-app-capabilities/configure-private-email-relay-service>
  - Other platforms (Android): <https://developer.apple.com/documentation/signinwithapple/incorporating-sign-in-with-apple-into-other-platforms>
  - Forums threads 762420 and 119198
- **Google:**
  - Credential Manager: <https://developer.android.com/identity/sign-in/credential-manager-siwg-implementation>
  - `GetGoogleIdOption.Builder`: <https://developers.google.com/identity/android-credential-manager/android/reference/com/google/android/libraries/identity/googleid/GetGoogleIdOption.Builder>
  - Client auth (SHA-1): <https://developers.google.com/android/guides/client-auth>
  - OIDC (`azp`, `nonce`): <https://developers.google.com/identity/openid-connect/openid-connect>
  - GoogleSignIn-iOS 10.1.0: <https://github.com/google/GoogleSignIn-iOS/releases/tag/10.1.0>
  - Native apps and embedded webviews: <https://developers.google.com/identity/protocols/oauth2/native-app>
  - IAP OAuth Admin API shutdown: <https://cloud.google.com/iap/docs/deprecations>
- **Android browser:** Auth Tab <https://developer.chrome.com/docs/android/custom-tabs/guide-auth-tab>; androidx.browser
  releases <https://developer.android.com/jetpack/androidx/releases/browser>.
- **OAuth:** RFC 8693 <https://www.rfc-editor.org/rfc/rfc8693>; RFC 8252; Auth0's native social token exchange
  <https://auth0.com/docs/api/authentication/token-exchange-for-native-social/token-exchange-native-social>.
- **Better Auth:**
  - Provider extensions: <https://better-auth.com/docs/plugins/oauth-provider/reference>
  - Issue #8023
  - Installed source: `@better-auth/oauth-provider/dist/authorize-*.mjs` (`tokenEndpoint`, `getOAuthProviderApi`,
    `createUserTokens`), `@better-auth/core/dist/oauth2/verify-id-token.mjs`, `better-auth/dist/oauth2/link-account.mjs`
- **Tauri:**
  - Installed `tauri` 3.0.0-alpha.6 (`src/plugin/mobile.rs`, `mobile/ios-api`, `mobile/android`)
  - `tauri-plugin` 3.0.0-alpha.4 (`src/build/mobile.rs`)
  - `tauri-plugin-opener` 3.0.0-alpha.3 (`inAppBrowser` = SFSafariViewController / Custom Tab; neither returns the callback)
  - `tauri-plugin-deep-link` 3.0.0-alpha.3 and plugins-workspace commit 93ac4cb5
