# Languages

Status: **done** — deployed 2026-12-23: 27 languages (Remy Sport's set) on `/sign-in`, `/consent`, `/account`, `/` and the code email, right-to-left for ar/fa/ur, and the `locale` claim (profile scope) live in production.

Goal: a person who uses Remy Sport in Thai signs in, consents and manages their account in Thai,
gets the sign-in code email in Thai, and every Remy app is told "this person reads Thai" (the
`locale` claim). Same tool, same language list and, wherever a sentence means the same, the same
translation as Remy Sport, so the two products read as one.

## Tool and languages

- **Paraglide JS 3.5 + inlang CLI 3.9** (Remy Sport's versions), message format plugin 4.x.
  `project.inlang/settings.json` holds the languages; the words live in `messages/{locale}.json`
  (flat `key → string`, `{placeholders}`).
- **27 languages, Remy Sport's list in its order**: th, en, ja, zh, es, pt, id, fr, tl, vi, ko, de,
  ru, tr, it, pl, uk, hi, ar, ms, bn, zh-TW, zh-HK, ur, fa, sw, nl: the 27 Remy Sport ships.
  English is the source.
- `bun run messages` compiles them into `src/paraglide/` (git-ignored, like Remy Sport). It runs in
  `postinstall`, `dev`, `build`, `test` and `check`, so a fresh clone and every gate are current.
  After editing `messages/*.json` while the dev server runs, run `bun run messages` again.
- `bun run i18n` runs `inlang check` (missing, empty or unused messages).
- Pages call messages directly: `m.sign_in()` (`src/lib/i18n.ts`). A missing message is a type
  error; a missing translation falls back to English silently, which
  `tests/i18n-messages.test.ts` turns into a failing test (every key, non-empty, same placeholders).

## What is translated

- `/sign-in` (incl. Turnstile and its own widget language, errors, a disabled Remy ID, cancelled
  Google/Apple sign-in, Google/Apple buttons), `/consent` (every scope an app or the MCP connector
  can ask for: `src/lib/consent-text.ts`, whose English must equal `src/lib/scopes.ts`'s), `/account`
  (every section incl. "Delete my Remy ID"; session places with country names from
  `Intl.DisplayNames`; devices as "{browser} on {os}"; dates from `Intl.DateTimeFormat` /
  `RelativeTimeFormat`), `/`, the top bar and footer, and the shared notice and confirm controls
  where `/account` uses them.
- The sign-in code email (subject and text), in the language of the screen the code was asked for.
- Server messages the sign-in page shows (verification check, email codes off) are written in the
  request's language by `src/auth.ts`; Better Auth's own errors are mapped by code on the page.
- **Not translated: `/admin/*`.** It is a staff tool; it stays English and always renders `lang="en"`.
  Its strings stay out of `messages/*.json`.

## Which language a page is in

`src/lib/locale.ts` (pure, tested in `tests/locale.test.ts`), applied per request by
`src/middleware/01.locale.ts`. First match wins:

1. a language **picked in this browser session** (`remy_locale_now`, session cookie)
2. the app's OIDC **`ui_locales`** on `/oauth2/authorize` — Better Auth carries the whole
   authorization query (signed) into `/sign-in` and `/consent`, so it holds for the whole flow,
   including the Google/Apple round trip
3. a language **picked before** in this browser (`remy_locale`, 400 days)
4. the signed-in person's **saved language** (`user.locale`)
5. the browser's **Accept-Language** (quality values honoured)
6. English

Tags are matched the way Remy Sport matches a device's languages (`src/lib/device-language.ts`
there): full tag, Chinese by script (`zh-Hant` → zh-TW, zh-HK/MO → zh-HK, `zh-Hans` → zh), then
language-region, then language (`pt-BR` → pt).

Decision: the owner's order was ui_locales → cookie → saved → Accept-Language. A pick made _now_
sits above ui_locales because the query Better Auth carries is signed and cannot be edited: without
step 1 the picker would do nothing on an app's sign-in page. An older pick (step 3) stays below
ui_locales, as asked: an app's hint wins over a choice made in some earlier visit.

The middleware writes `<html lang dir>` (via Void's `headDefaults`) and keeps the language in an
AsyncLocalStorage that Paraglide reads during the server render. In the browser, `src/lib/i18n.ts`
reads it back from `<html lang>`, so hydration always matches.

API calls from the sign-in page can't see its `ui_locales`, so the page hands its language over in
a short cookie (`remy_signin_locale`, 30 minutes) just before sending a code or starting Google/Apple
sign-in. The code email and the account's first saved language use it (`authRequestLocale`).

## Right to left

ar, fa and ur render `dir="rtl"` (`directionOf`, a fixed list rather than `Intl.Locale` text info,
which Firefox lacks, so server and browser agree). Translated pages use logical Tailwind utilities
(`ms-*`/`me-*`/`ps-*`/`pe-*`, `text-start`) instead of left/right ones; the email field and the
6-digit code boxes stay `dir="ltr"`.

## The language picker

`src/components/LanguagePicker.tsx`: a native `<select>` listing each language in its own words
(the names Remy Sport's locale lookup uses), Latin script A–Z, then other scripts. Where it is:
small, at the foot of the `/sign-in` card (every width); a labelled field in the Profile section
of `/account`; in the top bar of `/` and `/consent` from the `sm` width up. Never on `/admin/*`.
Picking sets both cookies, saves the account's language when signed in (oRPC
`account.setLocale`), and reloads; if saving fails, the `/account` field says so (the choice still
applies in this browser).

Remy Sport deliberately has no picker (it follows the device). Remy ID has one because a person can
arrive with an app's `ui_locales` or a borrowed browser and must be able to get out of a language
they can't read.

## The `locale` claim (gap 6)

- Stored on the Remy ID user: Better Auth `user.additionalFields.locale` (string, optional,
  `input: false` — nobody sets it through Better Auth's own endpoints).
- Set on sign-in when the account has none yet (new accounts, and accounts from before this), from
  the sign-in screen's language (`databaseHooks.session.create.after`, `src/lib/user-locale.ts`).
  Column added by migration `20261223101830_sour_slipstream.sql`.
- Changed by the person on `/account` (or the top-bar picker while signed in) through the oRPC
  procedure `account.setLocale`, which accepts only one of the 27 codes.
- Sent as the standard OIDC `locale` claim (BCP 47: `th`, `zh-TW`, ...) with the `profile` scope,
  in both the id_token (`customIdTokenClaims`) and `/oauth2/userinfo` (`customUserInfoClaims`), and
  advertised in `claims_supported`. No claim when the person has no saved language.
- The codes are exactly Remy Sport's, so Remy Sport can use the claim as its own locale code.
- The consent screen's `profile` line says so: "Display name and language".

## Adding or changing a message

1. Add it to `messages/en.json`, then to every other `messages/*.json` (the test fails until all 27
   have it, with the same `{placeholders}`).
2. Reuse Remy Sport's translation when its English is the same sentence.
3. `bun run messages`, then `bun run check`.
