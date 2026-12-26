// /consent's words for each requested scope, in the page's language (plans/languages.md). The
// English source stays in src/lib/scopes.ts (consentFor); messages/en.json repeats it word for word
// and tests/consent-text.test.ts fails if the two drift, so a scope's text changes in both places.
import { m } from "../../paraglide/messages.js";
import type { Locale } from "../shared/locale";
import type { ConsentText } from "../admin/scopes";
import { consentFor } from "../admin/scopes";

type Words = (inputs?: Record<never, never>, options?: { locale?: Locale }) => string;

/** Title and description per scope that reaches a consent screen. */
const CONSENT_WORDS = new Map<string, readonly [Words, Words]>([
  ["openid", [m.scope_openid_title, m.scope_openid_desc]],
  ["profile", [m.scope_profile_title, m.scope_profile_desc]],
  ["email", [m.scope_email_title, m.scope_email_desc]],
  ["offline_access", [m.scope_offline_access_title, m.scope_offline_access_desc]],
  ["setup:read", [m.scope_setup_read_title, m.scope_setup_read_desc]],
  ["setup:write", [m.scope_setup_write_title, m.scope_setup_write_desc]],
  ["setup:remove", [m.scope_setup_remove_title, m.scope_setup_remove_desc]],
  ["clients:read", [m.scope_clients_read_title, m.scope_clients_read_desc]],
  ["clients:delete", [m.scope_clients_delete_title, m.scope_clients_delete_desc]],
  ["apps:read", [m.scope_apps_read_title, m.scope_apps_read_desc]],
  ["apps:remove", [m.scope_apps_remove_title, m.scope_apps_remove_desc]],
  ["users:read", [m.scope_users_read_title, m.scope_users_read_desc]],
  ["audit:read", [m.scope_audit_read_title, m.scope_audit_read_desc]],
  ["keys:read", [m.scope_keys_read_title, m.scope_keys_read_desc]],
]);

/** The scopes with their own words (the rest show their name and a general line). */
export const TRANSLATED_SCOPES: ReadonlyArray<string> = [...CONSENT_WORDS.keys()];

/** What /consent says for one requested scope, in `locale` (the page's when omitted). */
export function consentText(scope: string, locale?: Locale): ConsentText {
  const options = locale ? { locale } : undefined;
  const words = CONSENT_WORDS.get(scope);
  if (words) {
    return { title: words[0]({}, options), detail: words[1]({}, options) };
  }
  return { title: consentFor(scope).title, detail: m.scope_other_desc({}, options) };
}
