// Which language a Remy ID page, email or `locale` claim is in, and which way it reads
// (plans/languages.md). Pure: no Worker, no React, so the server, the browser and the tests share
// one rule.
//
// The languages are Remy Sport's, from the same inlang project settings (project.inlang), so a
// person who uses Remy Sport in Thai signs in to it in Thai. Each language's code is used as is
// for `<html lang>`, the `locale` claim (BCP 47) and the account's saved language.
//
// A page's language, first match wins:
//   1. a language picked in this browser session (the picker; `remy_locale_now` cookie)
//   2. the app's OIDC `ui_locales` on /oauth2/authorize, which Better Auth carries in the query
//      of /sign-in and /consent for the whole flow
//   3. the language picked before in this browser (`remy_locale` cookie)
//   4. the signed-in person's saved language (user.locale)
//   5. the browser's Accept-Language
//   6. English
// 1 sits above 2 because the query /sign-in and /consent carry is signed by Better Auth and cannot
// be edited, so without it the picker would do nothing on an app's sign-in page.
//
// API calls from the sign-in page (the code email, the account's first saved language) cannot see
// the page's query, so the page hands its language over in `remy_signin_locale` first.
import { baseLocale, locales, toLocale } from "../../paraglide/runtime.js";
import type { Locale } from "../../paraglide/runtime.js";

export type { Locale };
export { baseLocale, locales };

/** Each language in its own words, for the picker: the names Remy Sport's locale lookup uses. */
export const LOCALE_NAMES: Readonly<Record<Locale, string>> = {
  th: "ไทย",
  en: "English",
  ja: "日本語",
  zh: "简体中文",
  es: "Español",
  pt: "Português",
  id: "Bahasa Indonesia",
  fr: "Français",
  tl: "Filipino",
  vi: "Tiếng Việt",
  ko: "한국어",
  de: "Deutsch",
  ru: "Русский",
  tr: "Türkçe",
  it: "Italiano",
  pl: "Polski",
  uk: "Українська",
  hi: "हिन्दी",
  ar: "العربية",
  ms: "Bahasa Melayu",
  bn: "বাংলা",
  "zh-TW": "繁體中文（台灣）",
  "zh-HK": "繁體中文（香港）",
  ur: "اردو",
  fa: "فارسی",
  sw: "Kiswahili",
  nl: "Nederlands",
};

/** A language picked in this browser session: outranks an app's `ui_locales`. Session cookie. */
export const LOCALE_NOW_COOKIE = "remy_locale_now";
/** A language picked in this browser before. */
export const LOCALE_COOKIE = "remy_locale";
/** The sign-in page's language, for the API calls it makes (the code email, the saved language). */
export const SIGNIN_LOCALE_COOKIE = "remy_signin_locale";
/** 400 days: the longest a browser keeps a cookie. */
export const LOCALE_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;
/** Long enough for a sign-in, including a code that takes its full 10 minutes. */
export const SIGNIN_LOCALE_MAX_AGE = 30 * 60;

// Languages written right to left. Decided here rather than by Intl.Locale's text info, which
// Firefox lacks, so the server's `<html dir>` and the browser always agree.
const RTL_LANGUAGES = new Set(["ar", "dv", "fa", "he", "ks", "ku", "ps", "sd", "ug", "ur", "yi"]);

/** Which way a language reads: "rtl" for Arabic, Persian, Urdu (and other RTL scripts), else "ltr". */
export function directionOf(locale: string): "ltr" | "rtl" {
  const language = locale.trim().split(/[-_]/)[0]?.toLowerCase() ?? "";
  return RTL_LANGUAGES.has(language) ? "rtl" : "ltr";
}

/**
 * The tags to try for one language tag, most exact first (Remy Sport's rule, src/lib/device-language.ts,
 * so the two products pick the same language for the same browser): the tag, then Chinese by its
 * script (`zh-Hant` is Traditional, Hong Kong's when the region says so; `zh-Hans` Simplified),
 * then language-region, then the language alone (`pt-BR` is `pt`).
 */
function tries(tag: string): Array<string> {
  const trimmed = tag.trim();
  const [lang = "", ...rest] = trimmed.split(/[-_]/);
  const script = rest.find((p) => p.length === 4)?.toLowerCase();
  const region = rest.find((p) => p.length === 2 || /^\d{3}$/.test(p))?.toUpperCase();
  const out = [trimmed];
  if (lang.toLowerCase() === "zh") {
    const traditional = script === "hant" || (!script && ["TW", "HK", "MO"].includes(region ?? ""));
    if (traditional) {
      out.push(region === "HK" || region === "MO" ? "zh-HK" : "zh-TW");
    } else {
      out.push("zh");
    }
  }
  if (region) {
    out.push(`${lang}-${region}`);
  }
  out.push(lang);
  return out;
}

/** The language we have for one tag (`th-TH` → `th`, `zh-Hant-TW` → `zh-TW`), if any. */
export function matchLocale(tag: string | null | undefined): Locale | undefined {
  if (!tag?.trim()) {
    return undefined;
  }
  for (const attempt of tries(tag)) {
    const found = toLocale(attempt);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** The first of `tags` (most wanted first) that we have. */
export function firstSupported(tags: Iterable<string>): Locale | undefined {
  for (const tag of tags) {
    const found = matchLocale(tag);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/**
 * `Accept-Language` as a list, most wanted first: quality values honoured (`en;q=0.5,th;q=0.9`
 * is Thai first), `*`, `q=0` and nonsense dropped.
 */
export function acceptedLanguages(header: string | null | undefined): Array<string> {
  if (!header) {
    return [];
  }
  return header
    .split(",")
    .map((part, i) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params.find((x) => x.trim().startsWith("q="));
      return { tag: tag.trim(), q: q ? Number.parseFloat(q.split("=")[1] ?? "0") : 1, i };
    })
    .filter((x) => x.tag && x.tag !== "*" && Number.isFinite(x.q) && x.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i)
    .map((x) => x.tag);
}

/** OIDC `ui_locales`: space-separated BCP 47 tags, most wanted first (OIDC Core §3.1.2.1). */
export function uiLocalesList(value: string | null | undefined): Array<string> {
  return value?.split(/\s+/).filter(Boolean) ?? [];
}

/** One cookie's value from a Cookie header, or undefined. */
export function readCookie(header: string | null | undefined, name: string): string | undefined {
  if (!header) {
    return undefined;
  }
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return undefined;
}

export type LocaleSource =
  | "picked"
  | "ui_locales"
  | "cookie"
  | "saved"
  | "accept-language"
  | "default";

/** What a request says about its language; anything missing or not ours is skipped. */
export interface LocaleSignals {
  /** `remy_locale_now`: picked in this browser session. */
  picked?: string | null;
  /** OIDC `ui_locales` (space-separated). */
  uiLocales?: string | null;
  /** `remy_locale`: picked in this browser before. */
  cookie?: string | null;
  /** The signed-in person's saved language (user.locale). */
  saved?: string | null;
  /** The Accept-Language header. */
  acceptLanguage?: string | null;
}

export interface NegotiatedLocale {
  locale: Locale;
  source: LocaleSource;
}

/** The language to use, and which signal chose it (see the order at the top of this file). */
export function negotiateLocale(signals: LocaleSignals): NegotiatedLocale {
  const candidates: Array<[LocaleSource, Locale | undefined]> = [
    ["picked", matchLocale(signals.picked)],
    ["ui_locales", firstSupported(uiLocalesList(signals.uiLocales))],
    ["cookie", matchLocale(signals.cookie)],
    ["saved", matchLocale(signals.saved)],
    ["accept-language", firstSupported(acceptedLanguages(signals.acceptLanguage))],
  ];
  for (const [source, locale] of candidates) {
    if (locale) {
      return { locale, source };
    }
  }
  return { locale: baseLocale, source: "default" };
}

/** The signals a page request carries, plus the signed-in person's saved language. */
export function requestSignals(
  request: { url: string; headers: Headers },
  saved?: string | null,
): LocaleSignals {
  const cookies = request.headers.get("cookie");
  let uiLocales: string | null = null;
  try {
    uiLocales = new URL(request.url).searchParams.get("ui_locales");
  } catch {
    // A request without a full URL (some tests) has no query to read.
  }
  return {
    picked: readCookie(cookies, LOCALE_NOW_COOKIE),
    uiLocales,
    cookie: readCookie(cookies, LOCALE_COOKIE),
    saved,
    acceptLanguage: request.headers.get("accept-language"),
  };
}

/**
 * The language of an auth API call from the sign-in page (the code email, the account's first
 * saved language): the page's own language when it handed it over, otherwise what the request
 * itself says. English when there are no headers at all (a call from the server).
 */
export function authRequestLocale(headers: Headers | null | undefined): Locale {
  if (!headers) {
    return baseLocale;
  }
  const cookies = headers.get("cookie");
  return (
    matchLocale(readCookie(cookies, SIGNIN_LOCALE_COOKIE)) ??
    negotiateLocale({
      picked: readCookie(cookies, LOCALE_NOW_COOKIE),
      cookie: readCookie(cookies, LOCALE_COOKIE),
      acceptLanguage: headers.get("accept-language"),
    }).locale
  );
}

/** A saved or claimed language, checked: one of ours, or null. */
export function savedLocale(value: unknown): Locale | null {
  return typeof value === "string" ? (toLocale(value) ?? null) : null;
}
