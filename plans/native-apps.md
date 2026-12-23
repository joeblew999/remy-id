# Native apps sign in with Remy ID

Status: **done** — proven locally with a real Tauri app 2026-12-23 (gap 3 of [remy-sport-on-remy-id.md](remy-sport-on-remy-id.md)). Consent for native clients and the `http://localhost` web-redirect rule landed 2026-12-23 (sections "Consent" and "Redirects for web clients"). The app side moves to the shared client in `clients/` ([apps-on-remy-id.md](apps-on-remy-id.md)).

A native app (Tauri on macOS/Windows/Linux/iOS/Android, or any iOS/Android app) signs in the
RFC 8252 way, which is what OAuth 2.1 requires of native apps:

1. The app makes a fresh `code_verifier`, `state` and `nonce`, and sends
   `code_challenge = BASE64URL(SHA-256(code_verifier))` with `code_challenge_method=S256`.
2. It opens `/api/auth/oauth2/authorize` in the **system browser**, never in its own webview. Google
   refuses to sign anyone in from an embedded webview, and in a webview the app could read what the
   person types.
3. The person signs in on Remy ID (email code, Google, Apple). Remy ID redirects the browser to the
   app's redirect URI with `code`, `state` and `iss`. The OS hands that URL to the app (a deep link),
   or the browser calls the app's loopback listener.
4. The app drops the callback unless `state` is the one it sent. Then it exchanges the code at
   `/api/auth/oauth2/token` with `code_verifier` and `client_id`, and **no secret**. A native app
   cannot keep a secret, so it is a public client.
5. It keeps the refresh token in the OS keychain, refreshes with `client_id` only, and signs out by
   revoking the refresh token.

## What Remy ID enforces for native clients

| Rule                                                                                                                                                                                                                                                                                                                                                                                                              | Where                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Registered only through the contract: `clients.register` (Web form, `bun run admin clients register --type native`, oRPC). Public: `tokenEndpointAuthMethod: "none"`, no secret, `requirePKCE: 1`, grants `authorization_code` + `refresh_token`. A secret is refused on create, rotate and update.                                                                                                               | `src/lib/clients.ts` `resolveClientShape`, `registerClient`, `updateClient`            |
| Redirect URIs: a private-use reverse-DNS scheme in path form, `scheme:/path` (lowercase, at least 2 labels, no host: `net.ubuntusoftware.remysport:/oauth/callback`); `http://127.0.0.1/…`, `http://[::1]/…` or `http://localhost/…`; or `https://` (claimed links). Refused: single-label schemes, `scheme://host/…`, wildcards, fragments, `https://` on loopback (**new**), and custom schemes on web clients. | `src/lib/admin.ts` `validateRedirectUri`                                               |
| Custom schemes match **exactly** at `/oauth2/authorize`: another path, a trailing slash or a different case gets Remy ID's error page, never a redirect to that URI.                                                                                                                                                                                                                                              | `@better-auth/oauth-provider` `findRegisteredRedirectUri` (dist `authorize-*.mjs`)     |
| Loopback: **only the port may vary** (RFC 8252 §7.3), and only for non-web clients. Register `http://127.0.0.1/callback`; `http://127.0.0.1:52096/callback` matches. Host and path must match: `localhost` does not match `127.0.0.1`.                                                                                                                                                                            | same, `stripLoopbackRedirectPort`                                                      |
| PKCE is mandatory for public clients: no `code_challenge` sends `error=invalid_request` ("pkce is required for public clients") back to the app with no code. `plain` is refused; S256 is the only method (`code_challenge_methods_supported: ["S256"]`). At the token endpoint a wrong or missing `code_verifier`, a secret, or a different `redirect_uri` gets a 400.                                           | provider `isPKCERequired`; authorize query schema (`code_challenge_method` enum S256)  |
| `redirect_uri` is required at authorize and bound to the code. The redirect carries `iss` (RFC 9207).                                                                                                                                                                                                                                                                                                             | provider `authorize` + `checkVerificationValue`                                        |
| Refresh tokens: only with `offline_access`. They rotate on every use. Replaying a rotated token revokes the whole family (reuse detection; `refreshTokenReuseInterval` 0). Each new refresh token lives 30 days, so the window slides; access tokens last 1 hour. An `offline_access` refresh token outlives the browser session it came from.                                                                    | provider `createRefreshToken`, `handleRefreshTokenGrant`, `isSessionBoundRefreshToken` |
| Revocation with `client_id` only (public client). Revoking a refresh token also kills its access tokens.                                                                                                                                                                                                                                                                                                          | provider `revokeEndpoint`                                                              |
| Discovery advertises public clients: `token_endpoint_auth_methods_supported` and `revocation_endpoint_auth_methods_supported` include `none` (**new**).                                                                                                                                                                                                                                                           | `src/auth.ts` `advertisedMetadata`                                                     |
| Native clients get no default post-logout URI (**new**; before, `http://127.0.0.1/` was derived from a loopback redirect). They have no launch URL and no tile on `/account` (**new**; before, a loopback redirect showed as an `http://127.0.0.1/` app).                                                                                                                                                         | `src/lib/clients.ts` `resolveClientShape` / `serializeClient`, `src/lib/apps.ts`       |
| Consent: a **new** native client asks for consent (`skipConsent: false`, once per set of scopes) unless the admin registers it with `--skip-consent true`; web clients still skip it. See "Consent" below.                                                                                                                                                                                                        | `REGISTER_CLIENT_DEFAULTS.nativeSkipConsent` in `src/contract/admin.ts`                |
| The id_token has `sub`, `aud` = client id, `nonce`, `sid`, `staff` and others, but **not** `email` or `name`. Those come from `/oauth2/userinfo`. Link users by `sub`.                                                                                                                                                                                                                                            | provider `createIdToken`                                                               |

Dynamic client registration stays off. Native clients are registered by an admin.

## Register a native client

```sh
# local dev server
REMY_ID_URL=http://localhost:5174 fnox exec -- bun run admin clients register \
  --name "Remy Sport (app)" --type native --client-id remy-sport-app \
  --redirect net.ubuntusoftware.remysport:/oauth/callback \
  --redirect http://127.0.0.1/callback        # optional: desktop loopback

# production: the same command without REMY_ID_URL (check the printed target)
```

- **Scheme = bundle identifier** (RFC 8252 §7.1): Remy Sport's `identifier` is
  `net.ubuntusoftware.remysport`. Remy Sport's `remy://localhost/` start page is an in-app
  protocol (`register_uri_scheme_protocol`), not an OS URL scheme. Leave it as it is: `remy:` would
  be refused anyway, because it has a single label.
- `--logout-redirect net.ubuntusoftware.remysport:/oauth/signed-out` only if the app will use
  RP-initiated logout in the browser (see Sign-out).
- `/admin/clients` now shows a **Setup snippet** for native clients: the authorize, token, refresh
  and revoke requests with the client's own id, redirect and scopes.
- The sign-in page names the app from `KNOWN_APPS` in `src/pages/sign-in.tsx`, or else shows the
  client id. Add `remy-sport-app` there when the id is decided.

## Prove it

- `bun run prove:native` (`cli/prove-native.ts`) runs against `REMY_ID_URL` / `--url`. It registers a
  throwaway native client through the contract, then plays the app and the system browser: discovery,
  registration rules, the full custom-scheme flow (state, iss, code, exchange without a secret,
  id_token checked against `/jwks`, userinfo), refresh rotation and reuse detection, refusals (no
  PKCE, `plain`, unregistered redirects, wrong or missing verifier, a secret, a different
  `redirect_uri`), loopback on a random port, revocation, and no `/account` tile. Then it disables
  and deletes the client. It refuses production unless you pass `--client-id <existing native client>`.
- `bun run prove:native -- --authorize-url "<url>" --open` acts as the system browser for a real app.
  It signs in for the authorize URL the app opened and hands the redirect to the OS (`open`).
- `tests/native-clients.test.ts` checks the same rules against the real `src/auth.ts` on node:sqlite.

**Real Tauri round trip (done 2026-12-23).** A throwaway Tauri 3.0.0-alpha.6 app (the line Remy Sport
is on), bundle id and scheme `net.ubuntusoftware.remysport.pkceproof`, built with
`bunx @tauri-apps/cli@3.0.0-alpha.6 build --bundles app`, used `tauri-plugin-deep-link`
3.0.0-alpha.3 and `tauri-plugin-opener`. The app made the PKCE pair and opened the system browser.
`prove:native --authorize-url … --open` signed in and passed the redirect to macOS. LaunchServices
delivered `net.ubuntusoftware.remysport.pkceproof:/oauth/callback?code=…` to the running app, which
then did all of this:

- checked `state` and `iss`
- exchanged the code with no secret
- verified the EdDSA id_token against `/jwks`
- called userinfo
- stored the refresh token in the macOS Keychain (`keyring` crate)
- refreshed, which rotated the token
- revoked it, and saw the revoked token refused
- deleted the Keychain item

Every step passed. The loopback variant (`--args loopback`, ephemeral `127.0.0.1` port) passed too.
The app lived in the session scratchpad (`…/scratchpad/tauri-pkce/`), which may be gone. The Rust
outline below is the part worth keeping.

## In a Tauri app

**Crates and plugins** (Tauri 3.0.0-alpha, as Remy Sport):

- `tauri-plugin-deep-link = "3.0.0-alpha.3"`
- `tauri-plugin-opener` (already in Remy Sport)
- `keyring = { version = "3", features = ["apple-native", "windows-native", "sync-secret-service"] }`
- `sha2`, `base64`, `getrandom`, `url`, and an HTTP client (`ureq` 2 was enough). Do the exchange in
  Rust: there is no CORS, and the verifier and refresh token never reach a web page.

**Config** in `tauri.conf.json`. `desktop` writes `CFBundleURLTypes`, and Windows/Linux
registrations. `mobile` with `appLink: false` is a custom scheme on iOS/Android:

```json
"plugins": {
  "deep-link": {
    "desktop": { "schemes": ["net.ubuntusoftware.remysport"] },
    "mobile": [{ "scheme": ["net.ubuntusoftware.remysport"], "appLink": false }]
  }
}
```

Add `"deep-link:default"` to the capability, as for each plugin.

**Rust outline** (what the proof app did):

```rust
// start: fresh secrets, remember them, open the system browser
let verifier = b64url(random(32));
let challenge = b64url(Sha256::digest(verifier.as_bytes()));
let (state, nonce) = (b64url(random(16)), b64url(random(16)));
pending.lock().replace(Pending { state, verifier, nonce, redirect_uri });
app.opener().open_url(authorize_url /* response_type=code&client_id&redirect_uri&scope=
    openid profile email offline_access&state&nonce&code_challenge&code_challenge_method=S256 */,
    None::<&str>)?;

// the OS hands the redirect back (macOS: an Apple Event to the running app)
app.deep_link().on_open_url(move |event| for url in event.urls() {
    if url.scheme() == SCHEME { std::thread::spawn(move || complete(app.clone(), url)); }
});

// complete: state first, then exchange with the verifier and no secret
if q["state"] != p.state { return; }                       // not ours: ignore, no exchange
let tokens = post_form(token_endpoint, &[("grant_type","authorization_code"), ("code",code),
    ("redirect_uri",&p.redirect_uri), ("client_id",CLIENT_ID), ("code_verifier",&p.verifier)]);
verify_id_token(&tokens.id_token, jwks_uri, issuer, CLIENT_ID, &p.nonce)?; // EdDSA, iss, aud, exp, nonce
keyring::Entry::new(SCHEME, "remy-id-refresh-token")?.set_password(&tokens.refresh_token)?;
let me = get(userinfo_endpoint).bearer(&tokens.access_token);         // email, name live here
```

**Tokens.**

- Refresh token: in the keychain (iOS/macOS Keychain, Windows Credential Manager, Secret Service on
  Linux). Never in `localStorage`, which Remy Sport's lint already forbids, and never in
  `tauri-plugin-store`, which writes a plain JSON file.
- Access token: in memory.
- Refresh with `grant_type=refresh_token&refresh_token=…&client_id=…`, then **write the new refresh
  token before using the access token**. Rotation revokes the old one, and replaying it revokes the
  family, so two refreshes racing log the person out. Keep one refresh in flight at a time.
- On `invalid_grant`, delete the keychain item and sign in again.

**Sign-out.**

1. `POST /api/auth/oauth2/revoke` with `token=<refresh>&token_type_hint=refresh_token&client_id=…`.
   This also kills that refresh token's access tokens.
2. Delete the keychain item.
3. Optional: to end the Remy ID browser session too, open
   `/api/auth/oauth2/end-session?id_token_hint=…&post_logout_redirect_uri=…` in the system browser.
   The logout URI must be registered with `--logout-redirect`.

**Platform notes, as found:**

- macOS hands a deep link only to a bundled app (`tauri build`), not to `tauri dev`.
- LaunchServices ignores the URL schemes of an app in a temp directory (bundle flag `in-temp-dir`).
  The proof app had to be copied out of `/private/tmp` and registered with `lsregister -f`.
- A running macOS app receives the URL as an Apple Event: no second instance, no single-instance
  plugin. On Windows/Linux the OS starts a new process with the URL as an argument. Add
  `tauri-plugin-single-instance` with its `deep-link` feature there.
- iOS/macOS: `ASWebAuthenticationSession` is the better system browser. It returns the callback only
  to the app that started it, so another app cannot claim the scheme, and it shares Safari's
  cookies. There is no official Tauri plugin. A small local one in `src-tauri/plugins/`, in the style
  of Remy Sport's `ios-sheets`, would wrap it. Android: Custom Tabs.
- Claimed `https://` redirects (universal links / App Links) are the strongest option (RFC 8252
  §7.2). Remy ID accepts https redirects on native clients. They need the Apple team id that Remy
  Sport's `plans/native-feel.md` is still waiting for.

## Consent

**Decided 2026-12-23: native clients ask for consent by default.** RFC 8252 §8.6 warns that a
private-use scheme does not prove which app is asking. While someone has a Remy ID session in the
browser, an app that claims the same scheme and uses Remy Sport's client id could get a code with no
click. PKCE does not stop this, because that app made its own verifier. The consent screen is that
click: the person sees which app is asking, once per set of scopes.

- A **new** native client gets `skipConsent: false` (`REGISTER_CLIENT_DEFAULTS.nativeSkipConsent`).
  Web and service clients keep `skipConsent: true` (their redirect is an https origin, so the code
  can only reach the app's own server).
- An **existing** native client keeps the setting it has: a re-sync without `skipConsent` changes
  nothing; registering again with `--skip-consent true|false` changes it.
- The admin can still skip it for a native app (`bun run admin clients register|update <id>
  --skip-consent true`, or **Skip consent** in `/admin/clients` → Manage), for example with
  `ASWebAuthenticationSession` or claimed https redirects, which do prove the app.
- `/admin/clients` (Manage → Consent, and the **Ask for consent** / **Skip consent** button) and
  `bun run admin clients list --details` (`Consent:`) show which it is, in the same words
  (`clientConsentText` in `src/lib/admin-catalog.ts`).
- Tests: `tests/native-clients.test.ts` "consent for native clients".

Asking on **every** authorization (not once per scope set) would need an authorize hook; not needed
while the default asks once.

## What Remy Sport would change (proposal; nothing done)

**Today.** Remy Sport's apps are a shell around the site. `src-tauri/tauri.conf.json` opens
`remy://localhost/` (the offline start page, `src-tauri/src/start.rs`), which goes on to
`https://remy.ubuntusoftware.net` (`devUrl` / `frontendDist`, with staging and production configs).
The person signs in **inside the webview** with the emailed code, and the session is the site's
cookie. `src/server/auth.config.ts` says: "No bearer plugin: the native apps load the site itself".
The "email code + bearer token" in the gaps table and the `auth.ts` header comment are out of date.

**If nothing changed.** Once Remy Sport's web sign-in goes through Remy ID (genericOAuth, like
remy-workforce), the apps would run that flow inside WKWebView. Email codes would work. "Continue
with Google" would not (Google blocks embedded webviews), and RFC 8252 forbids it. So the apps need
the native flow above, plus a bridge into the webview's cookie session.

**Changes, by file:**

1. **Remy ID**: register `remy-sport-app` (command above), on each Remy ID the app targets. Add it to
   `KNOWN_APPS`.
2. `src-tauri/Cargo.toml`: add `tauri-plugin-deep-link` 3.0.0-alpha.3, `keyring`, and the small
   crates above.
3. `src-tauri/tauri.conf.json`: the `plugins.deep-link` block above. `src-tauri/gen/apple` and
   `gen/android` pick up the scheme from it.
4. `src-tauri/capabilities/default.json`: `deep-link:default` and the new commands.
5. `src-tauri/src/lib.rs`: register the plugin. Add a new `remy_id` module with commands
   `remy_id_sign_in`, `remy_id_refresh` and `remy_id_sign_out`, following the outline above. The
   refresh token stays in Rust and the keychain. `sign_in` / `refresh` return only
   `{ id_token, access_token }` to the page. The same plugin serves the planned "Links open the app
   on their page" (`plans/native-feel.md`).
6. `src/platform/remy-id.ts`, the only place allowed to import Tauri (`PLATFORM_ARCHITECTURE.md`):
   in the app, the sign-in button calls `remy_id_sign_in` instead of navigating, then POSTs the
   tokens to the bridge below on the site's own origin. The cookie then lands in the webview.
7. `src/server/auth.config.ts` / `auth-options.ts`:
   - genericOAuth provider `remy-id`: the web client, used by browsers.
   - A small Better Auth endpoint, for example `POST /api/auth/remy-id/native`, as the bridge. It
     verifies the id_token against Remy ID's JWKS (iss, `aud = remy-sport-app`, exp, nonce). It calls
     userinfo with the access token and requires the same `sub`. It finds the user through the
     `remy-id` account (`accountId = sub`), the same row the web flow creates, and sets the session
     cookie.
   - Better Auth's own `signIn.social({ idToken })` does not fit as-is: genericOAuth checks
     `aud` = the web client id and reads `email` from the id_token, which Remy ID leaves out.
8. **Sign-out** in the app: Remy Sport's own sign-out (cookie), then `remy_id_sign_out`.
   **Silent re-sign-in** when the cookie expires: `remy_id_refresh` → the bridge.
9. Keep the emailed-code path as the fallback until step 4 of the order in
   remy-sport-on-remy-id.md.

Alternative, if the owner prefers not to have a second Remy ID client: the system browser runs
Remy Sport's own web flow, and Remy Sport hands the app a one-time, PKCE-bound token on its scheme
to redeem in the webview. This means more custom code in Remy Sport and none in Remy ID.
Recommendation: the native client above. It is standard, already proven, and keeps Remy Sport's
part to a bridge endpoint.

## Redirects for web clients

Found on the way, built 2026-12-23: a **web** client could be registered with an `http://localhost:…`
redirect, but `/oauth2/authorize` refused it ("Redirect URI must use HTTPS"), because the provider
allows http loopback only for non-web clients or through `allowInsecureRedirectUri`. Now one rule
(`webHttpRedirectAllowed` in `src/lib/admin.ts`) decides both registration (CLI, Web, MCP and REST
all go through `clients.register` / `clients.update`) and sign-in (`allowInsecureRedirectUri` in
`src/auth.ts`):

- **A local Remy ID** (its own URL is `http://localhost`, `127.0.0.1` or `[::1]`): web clients may
  redirect to http loopback, so an app on localhost can develop against it (Remy Sport on
  `http://localhost:5173` against `http://localhost:5174`). Web redirects still match exactly,
  port included.
- **A production Remy ID** (https): refused at registration, with the reason: use https, or register
  the app as native (public PKCE), where `http://127.0.0.1/<path>` matches any port (RFC 8252).
  Redirect URIs a production client already stored stay stored; registering again with them is
  refused.
- **One exception, `remy-id-mcp`**: Claude Code's OAuth callbacks `http://localhost:33418/callback`
  and `http://127.0.0.1:33418/callback`, which `bun run setup mcp` registers (and `--remove`
  removes with the client). They are allowed for that client only (another web client asking for
  them gets `invalid_request`, `src/lib/mcp-callback-gate.ts`), and its client secret is still
  required at the token endpoint.
- Tests: `tests/redirect-policy.test.ts` (registration on production and local; the real Better Auth
  config for both, including Claude Code's callbacks with and without the secret).
