// What Remy ID's error pages say for each status (src/pages/_error.tsx, _not-found.tsx): their
// heading (also the tab's title, src/pages/_error.server.ts), their sentence, and which way back
// they offer. The message Void hands an error page is never shown: it is English, and a failure's
// details stay in the logs; the reference (`error.id`) is what a person can send an administrator.
import { m } from "./i18n";

/** Which error screen a status gets. */
export type ErrorScreenKind = "not_found" | "sign_in" | "staff_only" | "failed";

export function errorScreenKind(status: number): ErrorScreenKind {
  switch (status) {
    case 404:
      return "not_found";
    case 401:
      return "sign_in";
    // The page gate refuses someone who isn't staff (src/middleware/02.page-gate.ts), and so does
    // a staff page's loader when the router does (src/app/page-rpc.ts).
    case 403:
      return "staff_only";
    default:
      return "failed";
  }
}

/** The heading of an error screen, also its tab title. */
export function errorTitle(kind: ErrorScreenKind): string {
  switch (kind) {
    case "not_found":
      return m.not_found_title();
    case "sign_in":
      return m.sign_in_required_title();
    case "staff_only":
      return m.staff_only_title();
    case "failed":
      return m.error_title();
  }
}

/** The sentence under the heading. */
export function errorBody(kind: ErrorScreenKind): string {
  switch (kind) {
    case "not_found":
      return m.not_found_body();
    case "sign_in":
      return m.sign_in_required_body();
    case "staff_only":
      return m.staff_only_body();
    case "failed":
      return m.error_body();
  }
}
