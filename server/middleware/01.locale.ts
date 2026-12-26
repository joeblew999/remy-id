// Every request's language (plans/languages.md, src/lib/locale.ts): the page renders in it, and
// `<html lang dir>` says it, so Arabic, Persian and Urdu pages read right to left.
//
// The language is kept per request (src/lib/request-locale.ts), where Paraglide's messages read
// it on the server; in the browser, src/lib/i18n.ts reads it back from `<html lang>`, so the page
// hydrates in the language the server chose.
//
// The staff tool (/admin/*) stays English. Its error pages (a person who isn't staff, a failure)
// are public screens in the person's language (src/pages/_error.server.ts).
import type { MiddlewarePaths } from "void/routes";
import { defineMiddleware } from "void";
import { baseLocale } from "../lib/shared/locale";
import { chooseLocale, personLocale } from "../lib/shared/request-locale";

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
  const staffArea = path === "/admin" || path.startsWith("/admin/");
  chooseLocale(c, staffArea ? baseLocale : personLocale(c));
  await next();
});
