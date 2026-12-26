// The language this request renders in (plans/languages.md, src/lib/locale.ts), on the server.
//
// The Worker renders pages for many people at once, and Paraglide's messages (`m.*`) ask
// `getLocale()` with no argument, so the language is kept per request: a Void request local
// (guide/request-state.md), which Paraglide reads first through its server store. In the browser,
// src/lib/i18n.ts reads it back from `<html lang>`, so a page hydrates in the language the server
// chose. Outside a request (tests, the build) there is none and Paraglide answers English.
//
// Set by src/middleware/01.locale.ts for the pages and APIs it covers, and by the error pages'
// head() (src/pages/_error.server.ts, _not-found.server.ts), which also render for addresses no
// middleware covers. Server only: pages and components never import it.
import { requestLocal } from "void";
import type { CloudContext } from "void";
import { getSession } from "void/auth";
import { overwriteServerAsyncLocalStorage } from "../../paraglide/runtime.js";
import type { Locale } from "./locale";
import { directionOf, negotiateLocale, requestSignals } from "./locale";

const chosen = requestLocal<Locale | null>(() => null);

/** This request's language, if one was chosen; none outside a request. */
function chosenLocale(): Locale | undefined {
  try {
    return chosen.get() ?? undefined;
  } catch {
    return undefined;
  }
}

overwriteServerAsyncLocalStorage({
  getStore: () => ({ locale: chosenLocale() }),
  // Paraglide's own middleware would call this; Remy ID sets the language with chooseLocale.
  run: <T>(_store: unknown, callback: () => T): T => callback(),
});

/** The signed-in person's saved language (user.locale), if the session has one. */
function savedLanguage(): string | null {
  const user = getSession()?.user;
  return user && "locale" in user && typeof user.locale === "string" ? user.locale : null;
}

/** The person's language for this request: src/lib/locale.ts's order, first match wins. */
export function personLocale(c: CloudContext): Locale {
  return negotiateLocale(requestSignals(c.req.raw, savedLanguage())).locale;
}

/** `<html lang dir>` for a language. */
export function htmlAttrsFor(locale: Locale): { lang: Locale; dir: "ltr" | "rtl" } {
  return { lang: locale, dir: directionOf(locale) };
}

/** The rest of this request renders in `locale`: Paraglide's messages, and `<html lang dir>`. */
export function chooseLocale(c: CloudContext, locale: Locale): void {
  chosen.set(locale);
  const head = c.get("headDefaults");
  c.set("headDefaults", { ...head, htmlAttrs: { ...head?.htmlAttrs, ...htmlAttrsFor(locale) } });
}

/**
 * For an error page's head(): the person's language for its words (set before it renders), and the
 * `<html lang dir>` to return. An error page is a public screen, so it is in the person's language
 * wherever it shows, a staff page's address included.
 */
export function errorPageLocale(c: CloudContext): { lang: Locale; dir: "ltr" | "rtl" } {
  const locale = personLocale(c);
  chosen.set(locale);
  return htmlAttrsFor(locale);
}
