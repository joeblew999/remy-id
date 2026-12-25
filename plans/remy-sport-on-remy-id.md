# Remy Sport on Remy ID

Status: **building** — Remy ID side: gaps 1–6 and N1 (hashed sign-in codes) deployed 2026-12-23; N2 (test sign-in per client), N3 (`login_hint` / `idp_hint`) and `http://localhost` redirects for web clients on a local Remy ID deployed 2026-12-23 (test sign-in dormant until `TEST_SIGN_IN=on`). Readiness audit 2026-12-23: **not ready** — Remy Sport moves only when every gate in "Ready to move when" is ticked, and steps 3–4 wait for the owner.

Goal: thin out Remy Sport (`../remy-sport`) by moving "who is this person" into Remy ID, so Remy
Sport keeps only "what may this person do". Remy ID stays identity-only (AGENTS.md).

## The design in one paragraph (from the readiness audit)

Remy Sport keeps its own Better Auth as a relying party of Remy ID (genericOAuth provider `remy-id`, as
remy-workforce does). Its `user` table, user ids, roles, statuses, relations, sessions, devices page and seed files
stay as they are. Remy ID replaces only how a real person proves who they are. Each person gains one row in Remy
Sport's `account` table (`providerId: "remy-id"`, `accountId: <sub>`), made at their first Remy ID sign-in from the
email Remy ID verified, and found by `sub` from then on. Seeded people and tests keep a narrow **test door**: Remy
Sport's own email code, only for reserved `.test` / `.invalid` addresses, only outside production. So the seeds, the
seeded unit tests, the page and screenshot tiers, the load tests and the demo picker work unchanged, and one new
browser test proves the real Remy ID round trip.

## What moves to Remy ID (identity)

| Remy Sport today                                                    | Under Remy ID                                                                                                              |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Email-code sign-in (codes hashed at rest, code emails, limits)      | Remy ID sign-in, plus Google/Apple and Turnstile, which Remy Sport lacks. Remy ID must hash its codes first (N1)           |
| Sign-in screens, code autofill (`plans/sign-in-code-autofill.md`)   | Remy ID's sign-in page                                                                                                     |
| Proving the email address                                           | Remy ID; Remy Sport copies email and `email_verified` from userinfo at each sign-in. Names stay Remy Sport's own           |
| Native (Tauri) apps: the site in a webview, email code, site cookie | First Remy ID's email code inside the webview (`idp_hint=email`, N3); later PKCE in the system browser + a cookie bridge   |
| Account deletion (`plans/account-deletion.md`, App Store)           | Remy ID deletes the identity and tells each app; Remy Sport runs its own deletion on that notice (it stays for Sport-only) |

## What stays in Remy Sport (authorization and business)

The six domain roles (several per account since 2026-12-11) and the SPECTATOR + ACTIVE default; the account lifecycle
(PENDING_APPROVAL, SUSPENDED, DEACTIVATED) and the rules engine (`src/server/decide.ts`); organisations (its own `org`
and `org_member` tables; there is no Better Auth organization plugin); multilingual `names`, search keys, push
subscriptions; its devices page (its sessions stay local; Remy ID's `/account` shows Remy ID's own sessions); the seeds.
Remy Sport keeps a small Better Auth of its own: the `remy-id` provider (genericOAuth, as remy-workforce does), its
additional fields and hooks, and the test door.

## People, roles and children (2026-12-23)

- **A role isn't a property of the account.** Remy Sport's own authorisation is relation-based
  (`remy-sport-biz` decision-002): what someone may do comes from their relation to a specific event, team
  or player (organiser of this event, head coach of this team, guardian of this player), and one person can
  hold any number of them. The "one role per user; two roles need two accounts" consequence in decision-001 is
  already gone from the code: since 2026-12-11 `user.role` is a comma list and "a coach may also organise"
  (src/server/handlers.ts:92-118, src/server/decide.ts:37-62). Only remy-sport-biz still says one role
  (decisions/decision-001-auth-provider.md:35, domain/actors.md:106). So one Remy ID → one Remy Sport user with
  several roles works today; updating the biz documents is question E9.
- **One person is not one email.** The same person may sign in with Google, with Apple (often through Apple's
  "Hide My Email" relay address) and with an email code. Remy ID has to link those to one identity: today it
  links only when the verified email matches and has no `/account` screen to connect or disconnect a sign-in
  method. This is designed with phones in [mobile-sign-in.md](mobile-sign-in.md).
- **Children.** Young players may have no email of their own; a guardian acts for them. In Remy Sport they are
  player records a guardian manages, not Remy ID accounts. Remy Sport has no age check, no guardian consent and no
  hand-over today (plans/privacy-inventory.md:230-232; nothing but the seed sets `player.user_id`). Open for the
  owner (E8): from what age a player gets their own Remy ID (the age of digital consent is 13–16 depending on the
  country; Remy Remotion enforces 16+), and how a guardian hands a profile over to the player.

## Gaps in Remy ID

1. **Languages**: Remy Sport ships 27 languages (Paraglide, `messages/*.json`; its notes say 29, the settings list
   27). Same tool and language list in Remy ID; honours OIDC `ui_locales`. ← deployed 2026-12-23 ([languages.md](languages.md))
2. **Devices with place labels** on `/account` (port Remy Sport's `request.cf` place capture). ← deployed 2026-12-23 (session city/region/country/network, `account.sessions.*` procedures)
3. Native PKCE proven with a Tauri app (deep link back). ← proven 2026-12-23, fixes deployed; the shared client in `clients/` does it for every app ([native-apps.md](native-apps.md))
   (the apps sign in today inside the webview with the emailed code and the site's cookie, not a bearer token)
4. Deletion notice to apps when an identity is deleted. ← deployed 2026-12-23 ([identity-lifecycle.md](identity-lifecycle.md))
5. Disable an identity everywhere (Remy ID level, separate from Remy Sport's suspensions). ← deployed 2026-12-23
6. A `locale` claim. ← deployed 2026-12-23

The readiness audit adds N1–N3 (below).

## Readiness audit (2026-12-23)

**Verdict: not ready.** In Remy ID, gaps 1 and 4–6 and the new N1–N3 are open; Remy Sport has no Remy ID provider,
no notice receiver and no admin it can reach outside dev; sign-in in the apps and in the installed web app is
unproven. Nothing found needs Remy ID to know about roles, approvals, relations, organisations or children. On the
owner's worry about seeding: with the design above the seeds don't change; what changes is how a seeded person
signs in (through the test door, which works as today) and one `account` row per real person.

Paths are in `../remy-sport` unless marked `biz:` (`../remy-sport-biz`) or `id:` (this repo). Read only; nothing
was run against a deployed database.

### (a) Inventory

| Area                             | Remy Sport today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Kind     | Under Remy ID                                                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------ |
| Sign-in                          | Better Auth through Void (auth.ts:19); `emailOTP` only: 6 digits, 10 min, hashed, 3 tries, open sign-up (src/server/auth.config.ts:305-330); passwords off (:111-113)                                                                                                                                                                                                                                                                                                                                                                                                                                                        | identity | Remy ID (email code, Google, Apple, Turnstile); Remy Sport adds genericOAuth `remy-id`                                   |
| Plugins                          | Only `emailOTP`: no admin, organization or bearer plugin, each removed on purpose (auth.config.ts:331-355)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | —        | Nothing to migrate                                                                                                       |
| `user` base columns              | id, name, email (unique), emailVerified, image, createdAt, updatedAt (.void/better-auth-schema.ts:4-11)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | mixed    | id stays Remy Sport's; email and emailVerified copied from userinfo; name stays (update hook drops it, :296-301)         |
| `user` extra fields              | `role` (comma list, indexed), `names`, `localeCode`, `statusCode`, `search`; all `input: false` except `localeCode` (auth.config.ts:156-216)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | domain   | Stay; never filled from claims (the `locale` claim may fill `localeCode` once, at creation)                              |
| Sessions                         | 30 days sliding, cookie cache off, city/country/network, IP from `cf-connecting-ip` (auth.config.ts:115-154; src/server/auth-options.ts:338-340)                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | domain   | Stay local; Remy ID's sessions are separate                                                                              |
| Auth hooks                       | Session create: refuse SUSPENDED/DEACTIVATED (auth.config.ts:229-243), place (:245-256), EMAIL channel after (:258-260, auth-options.ts:265-275); user create: SPECTATOR + ACTIVE + `search` (:277-287)                                                                                                                                                                                                                                                                                                                                                                                                                      | domain   | Unchanged: they fire on the Remy ID callback too                                                                         |
| `account`                        | One unused `credential` row per seeded person (db/examples/people.ts:286-294)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | link     | Gains `remy-id` + `sub`: the only link                                                                                   |
| `verification`                   | Hashed codes `<type>-otp-<email>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | identity | Remy ID's (plain text today: N1); Remy Sport's only for the test door                                                    |
| Cookies, origins                 | Host-only, `__Secure-` on https; `baseURL` and `trustedOrigins` from the request (auth-options.ts:185-228, 358-389)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | —        | Unchanged; one Remy ID callback per environment                                                                          |
| Abuse limits                     | No Turnstile, no `rateLimit` setting; Void turns on Better Auth's in-memory limiter (3 a minute on code routes, per isolate)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | identity | Remy ID: Turnstile, 5 a minute to send, 10 to sign in (id: src/auth.ts:268-276), also per isolate                        |
| Code email, autofill             | React Email in 27 languages, `Accept-Language` then the account's language, code in the subject, `noreply@remy.ubuntusoftware.net` (auth-options.ts:299-323; void.config.ts:90; plans/sign-in-code-autofill.md:3)                                                                                                                                                                                                                                                                                                                                                                                                            | identity | Remy ID's: being translated (gap 1, [languages.md](languages.md)); `one-time-code` field (id: src/pages/sign-in.tsx:516) |
| Roles                            | Six codes (db/schema/lookups.ts:405-412); several per account (decide.ts:37-62); added after sign-up through `SIGN_UP_AS_*` (db/kinds/platform.ts:36-49, handlers.ts:92-118); nobody becomes ADMIN                                                                                                                                                                                                                                                                                                                                                                                                                           | domain   | Stay                                                                                                                     |
| Lifecycle                        | PENDING_APPROVAL by a referee request; APPROVE_REFEREE, SUSPEND_PERSON, REINSTATE_PERSON by PLATFORM_ADMIN (db/kinds/person.ts:37-53); DEACTIVATED by own deletion; status re-read per request, but suspending leaves open sessions signed in (src/server/context.ts:271-276)                                                                                                                                                                                                                                                                                                                                                | domain   | Stays; Remy ID's disable is separate and arrives as a notice                                                             |
| Rules engine                     | `decide.ts` reads relations live from domain columns, no tuple table (decide.ts:99-126, 243-303; db/rules.ts:87-123); one gate (context.ts:235-248)                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | domain   | Untouched                                                                                                                |
| Who points at `user.id`          | 14 columns: event.organizer_user_id, event_co_organizer, game_referee, game_broadcast, meeting.created_by, meeting_participant, org_member, team_coach, player.user_id, guardian, subscription, user_notification_channel, user_notification_preference, player_team.player_user_id (copy) (db/schema/\*.ts); name keys and triggers (db/migrations/20261216080540_name_keys.sql, 20261216103029_hears.sql); unsubscribe tokens (src/server/api/unsubscribe.ts:104-105); meeting seats (src/server/api/moq.ts:188-264); the D1 bookmark (src/lib/db-bookmark.ts:21-28); about 290 test references (`usr_coach_001` 61 times) | domain   | Untouched, because `user.id` never changes                                                                               |
| Organisations                    | Own `org` / `org_member` (owner, admin, member) (db/schema/org.ts:11-50); INVITE_ORG_MEMBER inserts at once (db/kinds/org.ts:44-55); no active organisation (the comment at auth.config.ts:222-228 is stale)                                                                                                                                                                                                                                                                                                                                                                                                                 | domain   | Stay                                                                                                                     |
| Guardians, minors                | `guardian` table, players without accounts (db/schema/player.ts:16-47); SIGN_UP_PLAYER_AS_GUARDIAN (handlers.ts:307-323); no age check, consent or hand-over (plans/privacy-inventory.md:230-232)                                                                                                                                                                                                                                                                                                                                                                                                                            | domain   | Stay; Remy ID holds no children                                                                                          |
| Invitations, accounts for others | None: every hand-out needs an existing active account (decide.ts:675-728); the picker finds anyone by exact email (src/server/read.ts:1366-1371); admin "create user" was removed (plans/one-source-of-truth.md:505-506)                                                                                                                                                                                                                                                                                                                                                                                                     | domain   | Nothing needed from Remy ID                                                                                              |
| Admin                            | ADMIN comes only from the seed, `admin@remysport.test` (db/examples/people.ts:20-31), which never gets a fixed code on a deployment (src/shared/environment.ts:172,190): no reachable admin on staging or production; the last admin can't delete (handlers.ts:182-191)                                                                                                                                                                                                                                                                                                                                                      | domain   | Needs a bootstrap (hard part 4)                                                                                          |
| Devices page                     | Better Auth list and revoke sessions, place labels (src/lib/auth.ts:151-222, src/lib/devices.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | domain   | Stays (its sessions stay local)                                                                                          |
| Push                             | `user_notification_channel`, keyed by user; outlives sign-out and revoked sessions (db/schema/person.ts:44-76; src/screens/devices.tsx:214-218)                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | domain   | Stays; `account-disabled` deletes it                                                                                     |
| Account deletion                 | DELETE_OWN_ACCOUNT: deletes sessions, accounts, codes and relations, anonymises the user, refuses the last admin (handlers.ts:174-289)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | domain   | Stays; also runs on `account-purged`, with its refusals skipped                                                          |
| Native apps                      | The webview loads the site; email code; site cookie; no bearer plugin, deep link, Apple team or Android release key (src-tauri/tauri.conf.json:5-15; auth.config.ts:353-354; plans/finish-line.md:161-176)                                                                                                                                                                                                                                                                                                                                                                                                                   | identity | Email code in the webview first (N3); PKCE + cookie bridge later ([native-apps.md](native-apps.md))                      |
| Seeds                            | 22 people (1 admin, 3 organisers, 9 coaches, 2 players, 2 referees, 5 spectators; one pending, one suspended, one deactivated), 6 heavy and 60,000 large; fixed ids; direct inserts; `.test` / `.invalid` addresses (db/examples/people.ts:19-284; db/examples/heavy.ts:35-43; scripts/seed-large.ts:50,139-152; db/seed.ts:132-158)                                                                                                                                                                                                                                                                                         | domain   | Unchanged                                                                                                                |
| Test and demo sign-in            | Fixed `424242` on dev and staging, `TEST_OTP` on production; dev outbox; picker `/api/dev/accounts` (environment.ts:148-286; auth-options.ts:164-174; src/server/api/dev.ts:129-178; src/server/api/dev-accounts.ts:137-176)                                                                                                                                                                                                                                                                                                                                                                                                 | test     | The test door: the same mechanism, narrowed to reserved addresses                                                        |
| Tests                            | Vitest about 493, about 159 on seeded people with the actor injected, no sign-in (tests/helpers/rules-db.ts:130-142); Playwright `pages` (12 sign in), `screens` (1 setup), `screens:install` (2) and k6, all by two same-origin POSTs (tests/screens/dev-server.ts:68-104; tests/load/lib.js:44-92); `pages` gates both deploys (package.json:31-32)                                                                                                                                                                                                                                                                        | test     | Vitest untouched; browsers and k6 through the test door; one new real round trip                                         |
| Environments                     | dev (localhost:8787 and the tunnel), staging live, production down with an empty database, no preview (void.config.ts:80-110, 172-173; plans/move-to-void.md:25-30)                                                                                                                                                                                                                                                                                                                                                                                                                                                          | —        | One Remy ID, one web client per environment                                                                              |
| Other identity                   | stripe-connectrpc sits behind Rauthy and isn't called by Remy Sport (../stripe-connectrpc/README.md:14-16); MoQ tokens carry no user; no API keys; errors and analytics carry no user id                                                                                                                                                                                                                                                                                                                                                                                                                                     | —        | Nothing now; Rauthy → Remy ID service tokens later ([scopes.md](scopes.md) phase 2)                                      |

### (b) Hard parts, ranked, with the simplest design

1. **Automated and demo sign-in.** Every browser test, every k6 script and the demo picker sign in with two
   same-origin POSTs and a published code (tests/screens/dev-server.ts:68-104, tests/load/lib.js:44-92,
   src/screens/login.tsx:139-147), and `pages` gates both deploys. Through Remy ID they would need the redirects,
   Turnstile and its limit of 5 codes a minute, and staging's load tests would land on production Remy ID.
   **Simplest:** keep Remy Sport's email code as a test door, only for seeded, `@e2e.test` and `.invalid` addresses,
   on dev and staging, and on production only while it is a demo with `TEST_OTP` (today's rule, narrowed). Add one
   browser spec that signs in through Remy ID for real: against a local Remy ID and Void's inbox in dev, with N2 on
   staging.
2. **Native apps and the installed web app.** The apps load the site in a webview and sign in there; there is no
   deep link, Apple team or Android release key. Google refuses sign-in in webviews, and App Store guideline 4.8
   wants Sign in with Apple wherever Google is offered. **Simplest first step:** in the apps, Remy Sport asks Remy ID
   for the email code only (`idp_hint=email`, N3), so the webview never shows Google or Apple and 4.8 doesn't apply;
   the native flow with a cookie bridge ([native-apps.md](native-apps.md)) comes with the Apple team. Unproven: the
   redirect to Remy ID inside Tauri's webview (iOS, Android, Mac), and in the installed iPhone web app, which opens
   links to other sites in Safari (plans/ios-installed-web-app-links.md:3).
3. **Two lifecycles for one person.** Remy ID's disable and delete and Remy Sport's suspend and deactivate stay
   separate on purpose. A Remy Sport session lasts 30 days and won't notice a Remy ID disable without a receiver;
   Remy Sport's deletion refuses the last admin (handlers.ts:182-191), but a Remy ID delete can't be refused;
   suspending doesn't end sessions (context.ts:271-276); push rows outlive sign-out. **Simplest:** Remy Sport's
   notice receiver as [identity-lifecycle.md](identity-lifecycle.md) describes it: disabled → delete its sessions
   and push rows; enabled → nothing; purged → run its deletion with the refusals skipped, and drop the link. And
   SUSPEND_PERSON deletes sessions (a Remy Sport fix).
4. **No admin reachable outside dev.** The only admin is the seeded `admin@remysport.test`, which deployments keep
   from every published code, and `.test` gets no mail. Under Remy ID no test identity may become admin either.
   **Simplest:** a per-environment Remy Sport secret `ADMIN_EMAILS` (addresses Remy ID verified) that adds ADMIN at
   sign-in, the same model as Remy ID's own staff list. Remy ID's `staff` claim means Remy ID staff and is not used.
5. **Linking the people who already exist.** 14 columns, triggers and about 290 test references hang on `user.id`.
   **Simplest:** never change it; link through `account` (`remy-id`, `sub`). The first link needs a key both sides
   share, which is only the email: Better Auth links when Remy ID says `email_verified` and the local row is
   verified (node_modules/better-auth/dist/oauth2/link-account.mjs:170-172; every seeded row has
   `emailVerified: true`). That is as strong as today's sign-in, since both prove the inbox. After the first link,
   `sub` decides. Apple relay addresses won't match, so a person moving over signs in with the email code first and
   connects Apple in Remy ID afterwards (once Remy ID has that screen, [mobile-sign-in.md](mobile-sign-in.md)). This refines Order step 3's "not email": `sub` is the key, the email makes
   the first link once.
6. **Environments.** Remy Sport has dev, staging and production; Remy ID has production and local only. Production
   refuses `http://localhost` redirects for web clients; a local Remy ID allows them (native-apps.md, "Redirects for
   web clients"). Remy Workforce hard-codes Remy
   ID's host (../remy-workforce/src/auth.ts:6-7). **Simplest:** one Remy ID, one web client per environment
   (`remy-sport-dev` with localhost and the tunnel, `remy-sport-staging`, `remy-sport`), the issuer and client in Remy
   Sport's per-environment config, and a local Remy ID only for offline work. Production's final domain isn't
   chosen (void.config.ts:84-85): changing it later means new redirect URIs, and an app update for Apple.
7. **Languages.** Remy Sport's sign-in and code email come in 27 languages, three right to left; Remy Sport has no
   language cookie (middleware/03.language.ts:20-22). Remy ID's translations are being built
   ([languages.md](languages.md)). **Simplest:** gaps 1 and 6, with Remy Sport sending `ui_locales` as the screen's
   language (its auth options are built per request, so the provider's `authorizationUrlParams` can carry it) and
   using the `locale` claim only for a new account's `localeCode`.
8. **Security parity.** Remy ID stores sign-in codes in plain text (Better Auth's default; Remy Sport hashes them,
   auth.config.ts:324-327), and both limiters count per isolate. **Simplest:** N1 before anyone moves; a Cloudflare
   rate rule on the code routes later (not a gate).
9. **The email kept fresh.** Remy Sport copies the email into its EMAIL channel on every session
   (src/server/api/email-channel.ts:35-77) and finds people by exact email. **Simplest:** `overrideUserInfo: true` on
   the provider (the user update hook already drops `name`). Once Remy Sport's users can sign in with Apple, Remy
   Sport's senders must be registered with Apple's relay too (the day-7 checklist in mobile-sign-in.md registers
   only `ubuntusoftware.net`).
10. **Sign-out.** Signing out of Remy Sport leaves the Remy ID session in the browser, so the next sign-in is one
    tap. **Simplest:** Remy Sport's sign-out also ends the Remy ID session (genericOAuth `postLogoutRedirectURI`,
    question E5); Remy Sport keeps its devices page for its own sessions.

**Feared, but fine with this design:** the seeds (unchanged; fixed ids stay), the seeded unit tests (they inject the
actor and never sign in), roles and approvals (columns Remy Sport keeps), the rules engine (domain columns),
organisations, guardians and children (domain tables Remy ID never sees), invitations (none exist), staging data
(fixtures only, src/shared/environment.ts:133-147).

### (c) New gaps in Remy ID

In the style of [scopes.md](scopes.md); each goes through the contract and its surfaces (AGENTS.md).

| #   | Procedure / change                                                                                                                                              | Rule / scope                                        | Kind  | MCP                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----- | ---------------------------------------- |
| N1  | Sign-in codes hashed at rest: `emailOTP({ storeOTP: "hashed" })` in `src/auth.ts` (id: src/auth.ts:416-419 sets none, so Better Auth stores them in plain text) | config, no procedure                                | —     | —                                        |
| N2  | Test sign-in per client: `clients.register` / `clients.update` take `testSignIn: boolean` (default false); `clients.list` and `users.list` show it              | clients:write (lists: clients:read, users:read)     | write | never to change; `clients_list` shows it |
| N3  | `login_hint` (fill in the address) and `idp_hint=email\|google\|apple` (go straight to that method) on `/oauth2/authorize`, carried to `/sign-in`               | protocol (outside the contract, like `/api/auth/*`) | —     | —                                        |

- **N2 in detail.** An address under the reserved `.test` domain (RFC 2606) gets a fixed code instead of an email
  (a published constant like Remy Sport's `424242`: it reaches nobody real), and no Turnstile check. Such an identity
  is refused at `/oauth2/authorize` and `/oauth2/token` by every client without `testSignIn` (the staff-gate
  pattern: `access_denied`, `invalid_grant`), is never staff even if listed in `ADMIN_EMAILS`, and carries a Test
  badge in `/admin/users`. CLI `bun run admin clients update <id> --test-sign-in true|false`; Web `/admin/clients`
  → Manage → Test sign-in. On for `remy-sport-dev` and `remy-sport-staging`; on for `remy-sport` only while
  production is a demo (the `TEST_OTP` equivalent). Deleting a test identity sends `account-purged`, which deletes
  that seeded person on staging (hence the staging re-seed gate).
- **N2 is dormant on production (owner-safe default, 2026-12-23).** While on, anyone can sign in to Remy ID itself as a
  `.test` address with the published code and no Turnstile (only the rate limit stops junk accounts), so it works only
  when the Worker sets `TEST_SIGN_IN=on`. Turn it on when Remy Sport's staging needs it; before that, consider binding
  it to the requesting client so it can't create accounts on its own.
- **N2 as built (2026-12-23).** `src/lib/test-sign-in.ts`, `client_policy.testSignIn` (migration
  `20261223110438_fixed_krista_starr.sql`). The code is `424242` (`TEST_SIGN_IN_CODE`), stored hashed like any other.
  - **Staff are never test identities**, the other way round from the line above: a `.test` address listed in
    `ADMIN_EMAILS` is staff and gets an emailed code like any staff member. On production that email reaches
    nobody, so such an address can't sign in there at all, and nobody who uses the published code is ever staff.
    (Locally `admin@remy-id.test` stays the dev admin, code in Void's inbox.)
  - **Production only.** A local Remy ID (`http://localhost`) emails every code to Void's inbox and lets every client
    take every identity, as before, so local browser specs read the inbox (Remy Sport's dev plan above).
  - `/sign-in` skips the Turnstile widget's requirement for a `.test` address; the server skips Turnstile for test
    identities and sends no email (audited as "Test identity: no email sent…").
  - Refusals are audited as `auth.access_denied` ("Blocked a test identity: the app has no test sign-in"); a code issued
    while the switch was on is refused at `/oauth2/token` once it is off.
  - Switch: `bun run admin clients register|update <id> --test-sign-in true|false`, `/admin/clients` → Manage → Turn
    test sign-in on (with a confirm that says what it does) / off; audited as `client.policy_updated`. Off on create,
    kept on re-sync, refused on service clients. MCP shows it (`clients_list`, `users_list`) and can't change it
    (`clients:write` never rides on an MCP token).
  - Tests: `tests/test-sign-in.test.ts` (the real Better Auth config on a production and a local Remy ID).
- **N3 as built (2026-12-23).** `src/lib/sign-in-hints.ts`, `src/pages/sign-in.tsx`. Both hints pass through Better
  Auth's signed authorize query to `/sign-in`. `login_hint` (an email address) fills in the email field and goes on to
  Google / Apple as their `login_hint`. `idp_hint=email` shows only the email form; `google` / `apple` start that
  provider straight away (when it is set up; after an error the page shows every method). "Other ways to sign in"
  (27 languages) shows the rest. Unknown or disabled hints are ignored. Tests: `tests/sign-in-hints.test.ts`; proven
  in a real browser against the local Remy ID (pre-filled form, other methods one tap away, back at the app with a
  code; `idp_hint=google` straight to Google with the hint).
- **Already planned elsewhere, also needed:** `http://localhost` redirects for web clients
  ([native-apps.md](native-apps.md), built); the "add app" item with its events URL ([apps-on-remy-id.md](apps-on-remy-id.md));
  `account.delete` reachable from an app's sheet ([identity-lifecycle.md](identity-lifecycle.md)).
- **Considered and not needed:** `users.seed` / `users.import` (Remy Sport keeps its users; identities are made at
  first sign-in); invitations and identities made by staff (Remy Sport has neither: every hand-out needs an existing
  account, decide.ts:675-728); a service token from Remy Sport to Remy ID (Remy Sport never calls Remy ID's API;
  notices are pushed to it); roles, statuses or children in Remy ID (identity only).

### (d) Ready to move when

Remy Sport does not move until every gate is ticked.

**Remy ID**

- [ ] Gaps 4–5: Remy Sport's events URL receives `account-disabled`, `account-enabled` and `account-purged`, proven
      locally and against staging. _(Sender side built in `src/lib/security-events.ts`; waits on Remy Sport's receiver.)_
- [x] Gaps 1 and 6: `/sign-in`, `/consent`, `/account` and the code email in the 27 languages; `ui_locales`; the
      `locale` claim. _(Verified: 27 files in `messages/`, `ui_locales` in `src/lib/locale.ts`, `localeClaim` in `src/auth.ts`.)_
- [x] N1: sign-in codes hashed at rest. _(Verified: `storeOTP: "hashed"` in `src/auth.ts:737`.)_
- [x] N2: test sign-in per client (dormant on production until `TEST_SIGN_IN=on`).
- [x] N3: `login_hint` and `idp_hint=email`.
- [x] Web clients may redirect to `http://localhost` (native-apps.md): on a local Remy ID.
- [ ] Remy Sport's clients are registered for each environment through "add app", with the events URL; "remove app"
      round-trips (`bun run setup:selftest`).

**Remy Sport** (each change needs the owner's go)

- [ ] The `remy-id` provider per environment, beside the old email code; the user-create, session-refusal, place and
      EMAIL-channel hooks are tested on the callback path.
- [ ] Linking proven: a seeded person and a real person land on their existing user; their next sign-in finds them
      by `sub`.
- [ ] The test door is narrowed to reserved addresses outside production; `bun run pages`, `screens`,
      `screens:install` and the k6 scripts pass unchanged.
- [ ] One browser spec signs in through Remy ID for real (local Remy ID in dev, N2 on staging), in `deploy:staging`.
- [ ] The notice receiver (verify, dedupe `jti`, apply in `iat` order): disabled → sessions and push rows deleted;
      purged → the deletion runs without its refusals.
- [ ] A real admin signs in on staging and production; no test identity can become admin.
- [ ] SUSPEND_PERSON ends open sessions.
- [ ] Sign-out also ends the Remy ID session (unless E5 says otherwise).
- [ ] Staging can be re-seeded from fixtures with one command (today there is none, plans/one-source-of-truth.md:336-345).
- [ ] Rollback rehearsed on staging: with the old email code back on, the same people reach the same accounts.

**On devices**

- [ ] The Tauri app signs in through Remy ID's email code inside its webview on the iOS simulator, the Android
      emulator and the Mac.
- [ ] The installed web app signs in through Remy ID on an iPhone and on Android.

**Owner**

- [ ] Questions E1–E10 answered.

### (e) Questions only the owner can answer

| #   | Question                                                                                                             | Recommended default                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| E1  | Keep a test door in Remy Sport (its email code for seeded and `@e2e.test` addresses, never production after launch)? | Yes: seeds, tests, load tests and the demo picker stay as they are                                                            |
| E2  | One Remy ID for every Remy Sport environment, or a staging Remy ID as well?                                          | One, with a client per environment; a second Remy ID doubles the Google, Apple and Turnstile setup                            |
| E3  | Make the first link from the email Remy ID verified, then by `sub` only?                                             | Yes                                                                                                                           |
| E4  | Who is Remy Sport's admin on staging and production?                                                                 | A per-environment `ADMIN_EMAILS` secret in Remy Sport; you name the people                                                    |
| E5  | Does "Sign out" in Remy Sport also sign out of Remy ID?                                                              | Yes                                                                                                                           |
| E6  | When production comes back: start empty, or restore the real people from the 2026-12-11 dump?                        | Start empty (it was demo data; PDPA); restored people would link by email                                                     |
| E7  | "Delete account" in Remy Sport (mobile-sign-in.md Q4)                                                                | Opens Remy ID's "Delete my Remy ID" (every app); Remy Sport deletes its data on the notice, with today's handler              |
| E8  | From what age does a player get their own Remy ID, and how does a guardian hand a profile over?                      | 16+, as Remy Remotion; younger players stay guardian-managed records; hand-over is a later Remy Sport feature; check Thai law |
| E9  | Update remy-sport-biz decision-001 and actors.md: several roles per account, no org or role plugins?                 | Yes, to match the code since 2026-12-11                                                                                       |
| E10 | Until the Apple team exists, the apps offer only the email code (inside the webview)?                                | Yes: it keeps App Store guideline 4.8 out of play                                                                             |

### Cut-over and rollback

Per environment, dev → staging → production:

1. Register `remy-sport-<env>` with its events URL ("add app"); secrets into fnox and the Worker.
2. Deploy Remy Sport with the `remy-id` provider beside the old email code, the notice receiver and the admin list.
3. Check: a seeded and a real person sign in through Remy ID and land on their existing user; disable, enable and
   purge notices act; a suspended person is refused; the language follows.
4. The sign-in screen offers Remy ID only; the old email code stays on the server for 14 days. Rollback is showing it
   again: no data changes either way, because user ids never change (the `account` rows can stay).
5. Remove the old path for real addresses (Order step 4); the test door stays outside production.

Production is down with an empty database (plans/move-to-void.md:25-30, 74-77), so it can start on Remy ID directly,
with no dual run, unless E6 restores the old real people.

## Order

1. Finish scopes on the contract. ← done: steps 0–11 deployed 2026-12-23; step 12 (legacy REST cleanup) done 2026-12-24
2. Gaps 1–6 in Remy ID. ← agreed. N1–N3 ← proposed by the readiness audit; built 2026-12-23
3. Remy Sport signs in through Remy ID ("Cut-over and rollback": dev → staging → production, old path kept as
   fallback), existing users linked by Remy ID user id (`sub` in Remy Sport's `account`; the first link from the
   verified email). Only when every gate in "Ready to move when" is ticked. — waits for the owner
4. Remove Remy Sport's own sign-in for real addresses; the test door stays outside production. — waits for the owner
