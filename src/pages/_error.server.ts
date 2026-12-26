// The error page's title and language. It is a public screen, so it is in the person's language
// wherever it shows (a staff page's address too, where the rest is English), picked here before the
// page renders (src/lib/request-locale.ts).
import { defineHead } from "void";
import type { ErrorPageProps } from "void/pages";
import { errorScreenKind, errorTitle } from "../lib/shared/error-page";
import { errorPageLocale } from "../lib/shared/request-locale";

export const head = defineHead<ErrorPageProps>((c, { error }) => {
  const htmlAttrs = errorPageLocale(c);
  return { title: errorTitle(errorScreenKind(error.status)), htmlAttrs };
});
