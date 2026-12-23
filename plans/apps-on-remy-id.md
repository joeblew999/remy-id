# Every Remy app signs in through Remy ID

Status: **building** — agreed by the owner 2026-12-23. Shared client in `clients/` built (desktop and Android proven end to end; iOS builds and opens the sheet, full run waits for the simulator runtime). The "add app" item (with each app's events URL) and the token-exchange grant built and deployed 2026-12-23 (no apps registered yet; [mobile-sign-in.md](mobile-sign-in.md)). Left: registering each app once the owner picks its ids, the phone runs, Remy Sport; see "Work in flight". Remy ID honours `idp_hint` (`google`, `apple`, `email`) and `login_hint` since 2026-12-23 ([remy-sport-on-remy-id.md](remy-sport-on-remy-id.md) N3).

## The decision

Remy ID is the **only** service that talks to Apple and Google. Every Remy project, whether a website, a desktop
app or a phone app, signs in through Remy ID with standard OpenID Connect and never handles Apple or Google settings
itself. Remy Workforce already works this way on the web; phones work the same way.

```
 Remy Sport app ─┐
 other apps ─────┼──►  Remy ID  ──►  Apple / Google
 web apps ───────┘    (set up once)
```

**Done once, in Remy ID, for every project:**

- the Apple key, Services ID and client-secret rotation, and the endpoint where Apple sends account notices;
- the Google web client;
- checking provider tokens (web flow, and native identity tokens from phones);
- revoking Sign in with Apple when someone deletes their account (Apple requires it);
- the notices that tell each app a person was deleted or disabled ([identity-lifecycle.md](identity-lifecycle.md));
- one Remy account per person across every app.

**Per app** (Apple and Google require these per app, so they can't be shared), registered through Remy ID's setup
wizard as one **"add app"** item with an equally complete **"remove app"**, the same from CLI, Web and MCP through the
oRPC contract (AGENTS.md):

- its Remy ID clients: a web client (confidential) and/or a native client (public, PKCE);
- its bundle ID / Android package name, and the redirect URIs that follow from them;
- its Apple App ID with the Sign in with Apple capability (on the org team only);
- its Google iOS client (per bundle ID) and Android client (per package name + signing-certificate SHA-1s: debug,
  release, Play App Signing);
- the token audiences Remy ID accepts for its native buttons, and its notices address (`eventsUri`).

**Shared on the app side:** one client package that every app imports, supplying only its own IDs: a Tauri plugin
crate plus a small TypeScript package for sign-in (system sign-in sheet, and native Apple/Google buttons), refresh,
sign-out and keychain storage. It lives in this repo under `clients/`, next to the server it is tested against; apps
pin a git tag. Apps built another way (e.g. Hotwire Native) use the standard AppAuth libraries with the same
settings.

**Stays in each app:** roles, organisations, lifecycle statuses, data and push. Remy ID only says who the person is.

## The trade-off

Remy ID becomes the single place everyone signs in through: if it is down, nobody can sign in to any app. It stays
small because Remy ID runs on Cloudflare's network, and apps keep their own tokens after sign-in (access 1 hour,
refresh 30 days), so an outage only holds up new sign-ins and signs no one out.

## Apple timing

No usable Apple Developer account until about 2026-12-30 (moving from Germany to Australia as an organisation).
Google native is done for real first; every Apple path is built and tested against a fake Apple; Sign in with Apple
is configured only on the new org team (its user ids are team-scoped). The day-7 checklist is in
[mobile-sign-in.md](mobile-sign-in.md).

## Projects

Inventory of 2026-12-23, read from the sibling repos (`../<repo>`, paths below are inside each repo); addresses were
tried that day. Guesses are marked _(guess)_.

| Project                                             | What, where                                                                                                             | Signs in today                                                                               | Apps                                                                | Needs from Remy ID                                                                                       | Status                            |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------- |
| **Remy Workforce** (`remy-workforce`)               | Scouts, leads and payouts for Remy Sport; https://remy-workforce.gedw99.workers.dev, live                               | **Through Remy ID** (web client `remy-workforce`); roles in its own `scouts` table           | None                                                                | Has its web client. Missing: notices (`eventsUri`), linking people to `scouts` by `sub`                  | **Connected**                     |
| **Remy Sport** (`remy-sport`)                       | Basketball events, teams, live scores (Thailand); staging live, production down                                         | Own Better Auth, email code only; own users, 6 roles, statuses, orgs                         | **Tauri 3.0.0-alpha.6**: iPhone/iPad, Android, Mac; no store builds | Web + native clients, native Apple/Google buttons, notices, 27 languages + `locale`, devices with places | **Next** (Remy ID side under way) |
| **Remy Social**: SocialBot (`remy-social/wingpost`) | Social posts, players' messages, ads; https://social.remy.ubuntusoftware.net, live                                      | Own Better Auth, email code, **invite only**, then Wingpost's own session; levels read…full  | None                                                                | Web client, notices; invite list stays in the app                                                        | After Remy Sport                  |
| **Remy Social**: Hermoso (`remy-social/hermoso`)    | Engine with no screens (messages on 6 channels, ads on 16 platforms); https://ads.remy.ubuntusoftware.net, live         | No people: one server token                                                                  | None                                                                | Nothing (service tokens go through `fnox`, AGENTS.md)                                                    | Not a client                      |
| **Remy Remotion** (`remy-remotion`)                 | AI basketball stats and highlights; https://remy-remotion.gedw99.workers.dev, live                                      | Own Better Auth, email code + Turnstile, sign-up switch, 16+ birthday; staff, orgs, API keys | None                                                                | Web client, notices; age and sign-up checks stay in the app                                              | After Remy Social                 |
| **Naismith** (`remy-nash`, `remy-nash-content`)     | Rebuild of naismithfoundation.org (now WordPress/WooCommerce) on EmDash; https://naismith-foundation.gedw99.workers.dev | Only the CMS admin (EmDash, passkeys)                                                        | None                                                                | Later: a web client for paid members _(guess)_                                                           | Later (membership not built)      |
| **Remy Data** (`remy-data`)                         | Source records, scraping, audit; https://remy-data-scrape.gedw99.workers.dev, live                                      | No people: `OPERATOR_KEY` for writes                                                         | None                                                                | Nothing now; staff sign-in for the GUI some day _(guess)_                                                | Later / maybe never               |
| **Remy Video** (`remy-video`)                       | Shared video UI and contract packages; no deployment answers                                                            | None                                                                                         | None                                                                | Nothing until it has users                                                                               | Later                             |

**Experiments and copies, not projects of their own:** `remy-sport-void` is a second checkout of `remy-sport` on its
`void` branch. `remy-sport-emdash` and `remy-sport-preview` are two checkouts (branches `stages`, `preview`) of
Remy Sport's public EmDash site, meant for `www.remy.ubuntusoftware.net` (README.md:32), which does not resolve.
`icelight-remy-sport` is an untouched clone of `cliftonc/icelight` (analytics). `champs-circuit` is a Rust/Dioxus
port lifted from Remy Sport (AGENTS.md:12): no sign-in, no public address (crates/worker/wrangler.toml:1-3), but it
bundles under **the same id**, `net.ubuntusoftware.remysport` (crates/web/Dioxus.toml:22,49). `remy-sport-biz` is
business documents.

**Retired:** `remy-auth`, `remy-auth-app`, `remy-auth-app-layout` (the old prototype; don't copy). Its Capacitor
plan with native Google/Apple was only proposed (`remy-auth` plans/2026-12-17-capacitor-mobile-app.md:3, 16), but
https://remy-auth.gedw99.workers.dev still answers (302). `remy-video` still builds on its `@joeblew999/remy-ui`
package and mise tasks (remy-video package.json:16, README.md:17-21). `wingpost-fly` was retired 2026-12-13
(remy-social plans/retire-wingpost-fly.md:3).

**Checked, not Remy apps:** `charter` (a Go framework; its example has a Hotwire Native iOS shell,
`net.ubuntusoftware.charter-example`, placeholder team `ABCDE12345`), `ifclite-ubuntu`, `affiliate-tracking`,
`ubuntu-website`, `hotwire-skills`. `stripe-connectrpc` is Remy Sport's Stripe gateway: it talks to Remy Sport with
a bearer token and HMAC, and its admin calls sit behind a separate **Rauthy** OIDC issuer (README.md:14-16).

**Sign in with Apple:** no Remy repo has ever had it, or Google sign-in. There is no `applesignin` entitlement, no
`socialProviders`, and nothing in the git history of remy-sport, remy-auth, remy-remotion or remy-video. No repo
names a real Apple team. So no team-scoped Apple user ids need migrating, unless something was set up in the Apple
portal outside these repos (not checked).

### Remy Workforce

- Live at https://remy-workforce.gedw99.workers.dev. `workforce.remy.ubuntusoftware.net` is planned but does not
  resolve (README.md:21).
- Better Auth `genericOAuth`, provider `remy-id`: discovery on `remy-id.ubuntusoftware.net`, `client_secret_basic`,
  PKCE, `openid profile email offline_access`; passwords off (src/auth.ts:6-29). Registered with
  `bun run setup:client` → remy-id `register:client` (package.json:24).
- Roles ADMIN, CITY_LEAD, ADS_MANAGER, SCOUT and statuses APPLICANT, ACTIVE, PAUSED live in `scouts`, unique by email
  (src/db/schema/workforce.ts:5-35). Procedures only check "signed in" (src/app/router.ts:14). Nothing links a person
  to a scout row yet.
- Service tokens to Wingpost and Hermoso, and webhook secrets, through `fnox` (src/env.ts:5-12), not Remy ID.
- To add: an identity-notice receiver and its `eventsUri`; Thai and English (bilingual Help is planned, plans/README.md:15).

### Remy Sport

- **Addresses:** staging https://staging-remy.ubuntusoftware.net (live); production `remy.ubuntusoftware.net` (does
  not resolve; "down since 2026-12-11, and it was demo data before that", plans/finish-line.md:34-35); dev
  https://dev-remy.ubuntusoftware.net through a tunnel, and http://localhost:8787 (README.md:5-10,
  void.config.ts:86,98). The production host is "a development host" and the final domain is not chosen
  (void.config.ts:84-85).
- **Sign-in:** Better Auth through Void (auth.ts:19), `emailOTP` only: 6 digits, 10 minutes, hashed, 3 tries
  (src/server/auth.config.ts:310-330). No social providers ("today it is an emailed code only",
  plans/native-feel.md:70-71). No bearer plugin: the apps sign in inside the webview with the site's cookie
  (auth.config.ts:353-354). The comment at auth.ts:11 that still says "bearer token" is out of date.
- **Users:** Better Auth `user` in D1, plus `role` (one of six), `statusCode` (ACTIVE, PENDING_APPROVAL, SUSPENDED,
  DEACTIVATED) and `names` (auth.config.ts:166,209). Organisations are its own `org` and `org_member` tables (no
  organization or admin plugin). Account deletion is built (plans/account-deletion.md).
- **Apps:** Tauri 3.0.0-alpha.6 (src-tauri/Cargo.toml:55), each app a shell around the live site
  (tauri.conf.json:7-8, tauri.staging.conf.json:3, tauri.production.conf.json:3). There are `gen/apple` (XcodeGen
  `project.yml`) and `gen/android`. iPhone and iPad run in the simulator only; Android on the emulator only (Pixel 9,
  Android 37); the Mac app is an unsigned .dmg; no Windows or Linux (plans/finish-line.md:1133-1137). The only iOS
  archive (2026-12-07) is unsigned.
- **Bundle id and package name:** `net.ubuntusoftware.remysport` everywhere: tauri.conf.json:5,
  gen/apple/project.yml:9,20, gen/android/app/build.gradle.kts:19,22.
- **Apple team:** none. It is a free Personal Team with no `DEVELOPMENT_TEAM` (plans/finish-line.md:161-163).
  Entitlements hold only `aps-environment: development` (remy-sport_iOS.entitlements:7-8); the export method is
  `debugging` (ExportOptions.plist:6).
- **Deep links:** none registered yet. `remy://localhost/` is an in-app protocol (src-tauri/src/start.rs:15,
  lib.rs:12), not an OS scheme. There is no `tauri-plugin-deep-link` (Cargo.toml:22-40), no `CFBundleURLTypes`, and
  only the launcher intent filter (AndroidManifest.xml:19-24). `appLinks` is unset, so no association files are
  served (void.config.ts:56-65). Planned: `net.ubuntusoftware.remysport:/oauth/callback`, plus a loopback for the Mac
  ([native-apps.md](native-apps.md)).
- **Android signing:** `app/build.gradle.kts` has no `signingConfigs` and the repo has no keystore, so release
  builds are unsigned. Debug builds use each machine's own `~/.android/debug.keystore`. This Mac's (CN=Android
  Debug, valid until 2056) has SHA-1 `A9:F6:D8:81:55:15:20:5C:85:95:F6:70:B1:84:F3:E3:68:47:67:63` and SHA-256
  `21:7C:2E:18:9D:8C:13:7F:20:BE:72:76:98:FC:6A:FD:B4:6F:27:DF:21:C8:8F:56:B7:1D:C0:E8:67:37:B4:EE`. Other machines
  differ. There is no release or Play App Signing key yet, and no Play listing (plans/finish-line.md:876).
- **Needs from Remy ID:**
  - a web client `remy-sport` (callback `/api/auth/callback/remy-id`, as remy-workforce does) for dev, staging and
    production;
  - a native client `remy-sport-app`;
  - native Google: an iOS client for the bundle id and an Android client for the package with debug, release and Play
    SHA-1s;
  - native Apple: an App ID with Sign in with Apple on the org team;
  - `eventsUri`, gaps 1–6 of [remy-sport-on-remy-id.md](remy-sport-on-remy-id.md), and the webview cookie bridge in
    [native-apps.md](native-apps.md).
- **Blockers:**
  - No paid Apple team (about 2026-12-30), and so no App ID, Associated Domains or signed builds.
  - No Android release key.
  - The owner should confirm `net.ubuntusoftware.remysport` before "add app" registers it with Apple and Google. A
    store app can't change it later, and `champs-circuit` uses the same id.
  - ~~One role per user~~ — not a blocker: Remy Sport's code has let one person hold several roles since
    2026-12-11; only remy-sport-biz decision-001's text is stale (see [remy-sport-on-remy-id.md](remy-sport-on-remy-id.md)).
  - No real production users yet, so moving now is cheap.

### Remy Social (SocialBot)

- **Addresses:** Wingpost at https://social.remy.ubuntusoftware.net and Hermoso at https://ads.remy.ubuntusoftware.net.
  Both are live, at "stand-in addresses, until the name is picked" (README.md:9-10).
- **Wingpost sign-in:** Better Auth `emailOTP` with `disableSignUp: true`. Only people a Full user invited can sign
  in, with an access level `scope` (read, draft, write, full) on the Better Auth user. `routes/sign-in/finish.ts`
  then swaps the Better Auth session for Wingpost's own (wingpost/void/auth.ts:1-5,23,32). It is web only.
- **Hermoso:** no people. Its API and MCP take `HERMOSO_SERVER_TOKEN` (hermoso/void/README.md:20). Its Google and
  other OAuth (src/sign-in.ts:1-8) connects ad platforms; nobody signs in with it.
- **Needs from Remy ID:** a Wingpost web client and notices; `finish.ts` keeps the invite check. Bootstrap can set up
  the same pair for another site and domain (README.md:31-35), so the Remy ID provider should be per-site settings,
  not hard-wired _(guess)_.

### Remy Remotion

- **Address:** https://remy-remotion.gedw99.workers.dev (README.md:11). There is no domain of its own yet.
- **Sign-in:** Better Auth `emailOTP`, `captcha` (Turnstile), `admin` and `organization` (src/auth.ts:26), copied
  from Remy Social: the code, then `auth.finish` gives a Wingpost-style session (auth.ts:1-6). New accounts need
  `SIGN_UP` on and a birthday 16 or more years ago (auth.ts:94-104,139).
- **Users:** staff are users with role `admin`, who may sign in as someone. Teams are organizations, and API keys
  `rrt_` belong to an organization (plans/accounts.md:32,35). It has its own erase-account flow
  (src/contract/account.ts:59).
- **Apps:** none. The Hooper app it follows has a phone app, documented only.
- **Needs from Remy ID:** a web client and notices. Remy ID knows nothing of birthdays (identity only), so the 16+
  and sign-up-closed checks move to the app's first visit after Remy ID _(guess at the design)_.

### Naismith, Remy Data, Remy Video

- **Naismith:** the new EmDash site is live at https://naismith-foundation.gedw99.workers.dev (remy-nash
  README.md:10); the current site is WordPress + WooCommerce. The brief plans a paid "Membership / Curriculum Access"
  (remy-nash-content docs/nibf-build-brief-v1.md:54,93-95). That is when members need accounts; WooCommerce
  customers might need moving _(guess)_.
- **Remy Data:** writes need `OPERATOR_KEY` (docs/operations.md:29). No people sign in.
- **Remy Video:** packages only (README.md:3-6); no sign-in.

### Order

1. **Remy Workforce:** connected. Small follow-ups: a notice receiver with its `eventsUri`, and linking `scouts` by
   `sub`.
2. **Remy Sport:** first to move. The Remy ID side is under way; Remy Sport's side waits for the owner. Web first,
   then the apps once the Apple org team and an Android release key exist.
3. **Remy Social (Wingpost)**, next after Remy Sport:
   - It is live, web only, with a short invite list of staff.
   - The change is the remy-workforce pattern plus the existing `finish.ts` handoff.
   - The same staff use Remy Workforce (ADS_MANAGER and CITY_LEAD open its `/ads` and `/messages`), so one sign-in
     across both pays off at once.
   - Remy Remotion copied its sign-in, so this sets the pattern Remotion reuses.
4. **Remy Remotion:** more stays in the app (public sign-up switch, 16+ check, organizations, API keys, staff signing
   in as a user). It has the same players as Remy Sport, so one Remy account matters most here.
5. **Naismith:** when paid membership is built.
6. **Remy Data** and **Remy Video** only if they get people signing in. **Hermoso** never: it uses a server token.

## Work in flight

- [scopes.md](scopes.md) — the authorization refactor every new procedure builds on.
- [mobile-sign-in.md](mobile-sign-in.md) — the design for phones (system sheet and native buttons, token exchange,
  provider consoles, the day-7 Apple checklist). The token exchange and "add app" (`bun run setup app`,
  `/admin/apps`) are built.
- `clients/` — the shared app-side client.
- Apple server side against a fake Apple (client-secret rotation, setup probe, revoke, account notices).
- [native-apps.md](native-apps.md) — native sign-in proven with a real Tauri app.
- [remy-sport-on-remy-id.md](remy-sport-on-remy-id.md) — Remy Sport, the first app to move.
