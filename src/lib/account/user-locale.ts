// The person's saved language: user.locale, a Better Auth additional field (src/auth.ts), sent to
// apps as the OIDC `locale` claim with the profile scope (plans/languages.md, gap 6).
//
// Written in two places only: on sign-in when the account has none yet (the sign-in screen's
// language), and by the person through oRPC `account.setLocale`. Never through Better Auth's own
// endpoints (`input: false`).
import { and, db, eq, isNull } from "void/db";
import type { Locale } from "../shared/locale";
import { savedLocale } from "../shared/locale";

/**
 * Better Auth's user table, loaded when a write needs it: src/auth.ts imports this module, and Void
 * reads src/auth.ts before it has generated @auth-schema (guide/auth.md, "load that helper inside
 * the hook with `await import()`").
 */
async function users() {
  const { userTable } = await import("@auth-schema");
  return userTable;
}

/** Saves the person's language (`account.setLocale`). */
export async function setUserLocale(userId: string, locale: Locale): Promise<void> {
  const user = await users();
  await db.update(user).set({ locale, updatedAt: new Date() }).where(eq(user.id, userId));
}

/**
 * On sign-in: the sign-in screen's language becomes the account's, unless it already has one
 * (a choice the person made is never overwritten by the screen they happen to sign in from).
 */
export async function setUserLocaleIfUnset(userId: string, locale: Locale): Promise<void> {
  const user = await users();
  await db
    .update(user)
    .set({ locale, updatedAt: new Date() })
    .where(and(eq(user.id, userId), isNull(user.locale)));
}

/** The `locale` claim (BCP 47) for a user with the profile scope; nothing without either. */
export function localeClaim(user: object, scopes: ReadonlyArray<string>): { locale?: string } {
  const locale = savedLocale("locale" in user ? user.locale : null);
  return locale && scopes.includes("profile") ? { locale } : {};
}
