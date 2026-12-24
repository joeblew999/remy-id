// A page that doesn't exist (an address no page or route has, or a loader's 404), inside the
// site's layout and in the person's language (guide/pages-routing/errors.md). Its title and
// language come from _not-found.server.ts.
import type { ErrorPageProps } from "@void/react";
import { ErrorScreen } from "../components/ErrorScreen";

export default function NotFoundPage(_props: ErrorPageProps) {
  return <ErrorScreen kind="not_found" />;
}
