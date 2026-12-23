// The person's saved language: user.locale, a Better Auth additional field (src/auth.ts), sent to
// apps as the OIDC `locale` claim with the profile scope (plans/languages.md, gap 6).
//
// Written in two places only: on sign-in when the account has none yet (the sign-in screen's
// language), and by the person through oRPC `account.setLocale`. Never through Better Auth's own
// endpoints (`input: false`).
import type { D1DatabaseLike } from "./admin";
import type { Locale } from "./locale";
import { savedLocale } from "./locale";

/** Saves the person's language (`account.setLocale`). */
export async function setUserLocale(
  db: D1DatabaseLike,
  userId: string,
  locale: Locale,
): Promise<void> {
  await db
    .prepare('UPDATE "user" SET locale = ?, updatedAt = ? WHERE id = ?')
    .bind(locale, Date.now(), userId)
    .run();
}

/**
 * On sign-in: the sign-in screen's language becomes the account's, unless it already has one
 * (a choice the person made is never overwritten by the screen they happen to sign in from).
 */
export async function setUserLocaleIfUnset(
  db: D1DatabaseLike,
  userId: string,
  locale: Locale,
): Promise<void> {
  await db
    .prepare('UPDATE "user" SET locale = ?, updatedAt = ? WHERE id = ? AND locale IS NULL')
    .bind(locale, Date.now(), userId)
    .run();
}

/** The `locale` claim (BCP 47) for a user with the profile scope; nothing without either. */
export function localeClaim(user: object, scopes: ReadonlyArray<string>): { locale?: string } {
  const locale = savedLocale("locale" in user ? user.locale : null);
  return locale && scopes.includes("profile") ? { locale } : {};
}
