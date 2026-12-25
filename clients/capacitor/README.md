# capacitor-remy-id

Sign in through Remy ID from a Capacitor 9 app on iPhone and Android. The functions are the same as the Tauri
plugin's page bindings: `signIn`, `cancelSignIn`, `currentUser`, `accessToken`, `signOut`.

- **Remy ID's page** opens in the system browser (`@capacitor/browser`), never in an embedded web view.
- **Native Google and Apple buttons** (`@capgo/capacitor-social-login`) are traded for a Remy ID sign-in. Without
  their settings, and for Apple on Android, the button opens Remy ID's page instead.
- **The session** is kept in the iOS Keychain, or a file sealed by the Android Keystore
  (`@aparajita/capacitor-secure-storage`). Only the refresh token is stored. Unlike the Tauri plugin, the page's
  JavaScript handles it, so don't load other people's scripts in the app.

## In an app

1. Ask Remy ID's staff to add the app, with its bundle id and package name. For native buttons, also give them the
   Google iOS and Android client ids, and ask for native Apple.
2. Register the redirect, `<bundle id or package name, lowercased>:/oauth/callback`: the scheme goes in
   `CFBundleURLTypes` (`Info.plist`) and in an intent filter (`AndroidManifest.xml`).
3. For the native buttons on iPhone, add the Sign in with Apple capability, and Google's reversed client id as a second
   URL scheme.
4. Turn Facebook off under `plugins.SocialLogin.providers` in `capacitor.config.json`.

`../examples/capacitor-signin` does steps 2 and 4.

## Try the example

From the repo root, after the main README's "Try it" steps. No secrets needed.

```sh
bunx vp dev --port 5174          # Remy ID, in its own terminal
bun run client:capacitor:ios     # or client:capacitor:android: builds the app and opens it on a phone
bun run client:capacitor:prove   # taps through sign-in on every simulator and emulator that is running
```

iPhone needs a Mac with Xcode. Android needs an emulator; mise installs the SDK's command-line tools, and
Remy Sport's `bun run android:sdk` shows the packages to add. The sign-in code is in the local inbox, at the
address the server prints as `Email inbox:`.

`bun run client:check` checks this library and the example.
