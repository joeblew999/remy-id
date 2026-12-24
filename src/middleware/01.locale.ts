// Every request's language (plans/languages.md, src/lib/locale.ts): the page renders in it, and
// `<html lang dir>` says it, so Arabic, Persian and Urdu pages read right to left.
//
// The Worker renders pages for many people at once, and Paraglide's messages (`m.*`) ask
// `getLocale()` with no argument, so the language is kept per request in an AsyncLocalStorage that
// Paraglide reads first on the server (Remy Sport does the same, middleware/04.language-store.ts).
// In the browser, src/lib/i18n.ts reads it back from `<html lang>`, so the page hydrates in the
// language the server chose.
//
// The staff tool (/admin/*) stays English.
import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewarePaths } from "void/routes";
import { defineMiddleware } from "void";
import { getSession } from "void/auth";
import { overwriteServerAsyncLocalStorage } from "../paraglide/runtime.js";
import type { Locale } from "../lib/locale";
import { baseLocale, directionOf, negotiateLocale, requestSignals } from "../lib/locale";

const store = new AsyncLocalStorage<{ locale?: Locale }>();
overwriteServerAsyncLocalStorage(store);

/** The signed-in person's saved language (user.locale), if the session has one. */
function savedLanguage(): string | null {
  const user = getSession()?.user;
  return user && "locale" in user && typeof user.locale === "string" ? user.locale : null;
}

/** Pages and the APIs that answer in words; static assets skip the Worker (Void's `paths`). */
export const paths = [
  "/",
  "/sign-in",
  "/consent",
  "/account",
  "/admin/**",
  "/api/**",
] as const satisfies MiddlewarePaths;

export default defineMiddleware(async (c, next) => {
  const path = c.req.path;
  const locale =
    path === "/admin" || path.startsWith("/admin/")
      ? baseLocale
      : negotiateLocale(requestSignals(c.req.raw, savedLanguage())).locale;
  const head = c.get("headDefaults");
  c.set("headDefaults", {
    ...head,
    htmlAttrs: { ...head?.htmlAttrs, lang: locale, dir: directionOf(locale) },
  });
  return store.run({ locale }, () => next());
});
