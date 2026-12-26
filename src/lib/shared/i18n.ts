// Screen text for Remy ID's own pages (plans/languages.md). The words are Paraglide's (`m.*`),
// compiled from messages/*.json by `bun run messages`: call them directly (`m.sign_in()`), so a
// missing message is a type error. A missing *translation* is not (Paraglide falls back to
// English): tests/i18n-messages.test.ts catches that.
//
// The language itself is decided once per request, on the server (src/lib/request-locale.ts: by
// src/middleware/01.locale.ts, or by an error page's head()), and written into `<html lang>`. In the browser, Paraglide reads it back from there, so a page
// hydrates in the language the server rendered and never guesses on its own.
import { baseLocale, getLocale, overwriteGetLocale, toLocale } from "../../paraglide/runtime.js";
import type { Locale } from "../../paraglide/runtime.js";
import {
  LOCALE_COOKIE,
  LOCALE_COOKIE_MAX_AGE,
  LOCALE_NOW_COOKIE,
  SIGNIN_LOCALE_COOKIE,
  SIGNIN_LOCALE_MAX_AGE,
} from "./locale";

import { m } from "../../paraglide/messages.js";

export { m };

if (typeof document !== "undefined") {
  overwriteGetLocale(() => toLocale(document.documentElement.lang) ?? baseLocale);
}

/** The language this page is in. */
export function pageLocale(): Locale {
  return getLocale();
}

function setCookie(name: string, value: string, maxAge?: number) {
  const secure = window.location.protocol === "https:" ? "; secure" : "";
  const age = maxAge === undefined ? "" : `; max-age=${maxAge}`;
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; samesite=lax${age}${secure}`;
}

/**
 * The language picker's choice, for this browser: from now on (`remy_locale`), and above an app's
 * `ui_locales` for the rest of this browser session (`remy_locale_now`). The caller reloads.
 */
export function rememberLocaleChoice(locale: Locale): void {
  setCookie(LOCALE_COOKIE, locale, LOCALE_COOKIE_MAX_AGE);
  setCookie(LOCALE_NOW_COOKIE, locale);
}

/**
 * Before a sign-in call (sending a code, Google or Apple): hand this page's language to the server,
 * which cannot see the page's `ui_locales`, so the code email and the new account's language match
 * what the person is reading.
 */
export function handOverSignInLocale(): void {
  setCookie(SIGNIN_LOCALE_COOKIE, getLocale(), SIGNIN_LOCALE_MAX_AGE);
}

/**
 * A message split around one value, so the page can style the value without breaking the
 * language's word order: `const [before, after] = around((email) => m.code_sent_to({ email }))`.
 */
export function around(render: (slot: string) => string): [string, string] {
  const slot = "\u0000";
  const text = render(slot);
  const at = text.indexOf(slot);
  return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at + slot.length)];
}

/**
 * The Intl locale for numbers and dates in a language. Arabic and Urdu keep Western digits, as
 * their messages (and Remy Sport's) do; Persian and Bengali use their own, as theirs do.
 */
export function intlLocale(locale: string = getLocale()): string {
  return locale === "ar" || locale === "ur" ? `${locale}-u-nu-latn` : locale;
}

/** A count in this page's digits, for a message's number (`{seconds}`, `{shown}`). */
export function formatCount(value: number, locale: string = getLocale()): string {
  return new Intl.NumberFormat(intlLocale(locale)).format(value);
}

/** A date and time in this page's language ("23 Dec 2026, 16:05"); "" for no or a bad value. */
export function formatDateTime(
  value: string | number | Date | null | undefined,
  locale: string = getLocale(),
): string {
  if (value === null || value === undefined || value === "") {
    return "";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return new Intl.DateTimeFormat(intlLocale(locale), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "now", "5 minutes ago", "yesterday" in this page's language; past a week, the date. */
export function formatSince(
  value: number,
  now: number = Date.now(),
  locale: string = getLocale(),
): string {
  const ago = now - value;
  if (!Number.isFinite(ago)) {
    return "";
  }
  if (ago >= 7 * DAY) {
    return formatDateTime(value, locale);
  }
  const rtf = new Intl.RelativeTimeFormat(intlLocale(locale), { numeric: "auto" });
  if (ago < MINUTE) {
    return rtf.format(0, "second");
  }
  if (ago < HOUR) {
    return rtf.format(-Math.floor(ago / MINUTE), "minute");
  }
  if (ago < DAY) {
    return rtf.format(-Math.floor(ago / HOUR), "hour");
  }
  return rtf.format(-Math.floor(ago / DAY), "day");
}

/**
 * A server's own words on an English page, the page's translated words otherwise. Remy ID's
 * oRPC procedures and Better Auth answer in English; a Thai page shows its Thai fallback instead.
 */
export function serverOr(message: string | null | undefined, translated: string): string {
  return message && getLocale() === baseLocale ? message : translated;
}

/** Better Auth's client error: `code` ("INVALID_OTP", ...), `message`, HTTP `status`. */
export interface AuthClientError {
  code?: string | undefined;
  message?: string | undefined;
  status?: number | undefined;
}

/**
 * Words for a Better Auth error on the sign-in page. Its own codes are translated here; remy-id's
 * hooks (src/auth.ts: verification check, email codes off) already answer in the page's language,
 * so their message is shown as sent.
 */
export function authErrorText(error: AuthClientError, fallback: string): string {
  switch (error.code) {
    case "INVALID_OTP":
    case "OTP_EXPIRED":
      return m.code_invalid();
    case "TOO_MANY_ATTEMPTS":
      return m.code_too_many_attempts();
    // A disabled Remy ID (src/lib/identity-lifecycle.ts refuses its sign-in).
    case "account_disabled":
      return m.account_disabled();
    case "TURNSTILE_REQUIRED":
    case "TURNSTILE_FAILED":
    case "EMAIL_OTP_OFF":
      return error.message || fallback;
    // The sign-in code email was refused (src/lib/sign-in-code-email.ts): a suppressed address,
    // or a failure retrying would not fix.
    case "EMAIL_UNDELIVERABLE":
      return m.code_send_bounced();
    case "EMAIL_SEND_FAILED":
      return m.code_send_failed();
    default:
      if (error.status === 429) {
        return m.too_many_requests();
      }
      if (error.status !== undefined && error.status >= 500) {
        return m.err_internal_server_error();
      }
      return serverOr(error.message, fallback);
  }
}

/**
 * Cloudflare Turnstile's own language codes for ours; "auto" (the browser's) where Turnstile has
 * none (bn, sw, ur).
 */
const TURNSTILE_LANGUAGE: Partial<Record<Locale, string>> = {
  ar: "ar-eg",
  de: "de-de",
  en: "en-us",
  es: "es-es",
  fa: "fa-ir",
  fr: "fr-fr",
  hi: "hi-in",
  id: "id-id",
  it: "it-it",
  ja: "ja-jp",
  ko: "ko-kr",
  ms: "ms-my",
  nl: "nl-nl",
  pl: "pl-pl",
  pt: "pt-br",
  ru: "ru-ru",
  th: "th-th",
  tl: "tl-ph",
  tr: "tr-tr",
  uk: "uk-ua",
  vi: "vi-vn",
  zh: "zh-cn",
  "zh-TW": "zh-tw",
  "zh-HK": "zh-tw",
};

/** The language to ask Turnstile's verification check for on this page. */
export function turnstileLanguage(locale: Locale = getLocale()): string {
  return TURNSTILE_LANGUAGE[locale] ?? "auto";
}
