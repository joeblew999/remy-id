// The not-found page's title and language. It also shows for addresses no middleware covers, so
// it picks the person's language itself (src/lib/request-locale.ts) before the page renders.
import { defineHead } from "void";
import type { ErrorPageProps } from "void/pages";
import { errorTitle } from "../lib/shared/error-page";
import { errorPageLocale } from "../lib/shared/request-locale";

export const head = defineHead<ErrorPageProps>((c) => {
  const htmlAttrs = errorPageLocale(c);
  return { title: errorTitle("not_found"), htmlAttrs };
});
