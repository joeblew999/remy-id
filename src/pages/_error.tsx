// Every other failed page, inside the site's layout and in the person's language
// (guide/pages-routing/errors.md): someone who isn't staff on /admin (403, the page gate), a
// request that needs sign-in (401), and unexpected failures with the reference to send an
// administrator. Its title and language come from _error.server.ts; its words from
// src/lib/error-page.ts.
import type { ErrorPageProps } from "@void/react";
import { ErrorScreen } from "../components/ErrorScreen";
import { errorScreenKind } from "../lib/shared/error-page";

export default function ErrorPage({ error }: ErrorPageProps) {
  return <ErrorScreen kind={errorScreenKind(error.status)} reference={error.id} />;
}
