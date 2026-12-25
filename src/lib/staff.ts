// Who is staff (plans/product.md stage 8): the one check every "is staff" decision asks, from the
// /admin/* page gate and the scope checks to the staff-only sign-in gate and the `staff` claim.
//
//   ADMIN_EMAILS (Worker secret)   the bootstrap list: always staff, never changed from a screen
//   staff_member (D1)              the people staff add and remove in /admin/users (users.staff.*)
//
// isStaff answers from ADMIN_EMAILS first (no query), then with one primary key lookup on the D1
// primary (createDb(env.DB, { session: "first-primary" }), src/lib/primary-db.ts), so someone removed
// from staff loses it on the very next request, whatever replica served the last one. One read per
// request and address (requestMemo); users.staff.add and users.staff.remove forget it.
//
// What only the bootstrap list decides (it can't be disabled, deleted, merged or removed here, and
// it gets past a disabled mark) asks isBootstrapStaff (src/lib/admin.ts) instead.
//
// No @auth-schema here: src/auth.ts loads this module at import time (through the staff gate).
import { staffMember } from "@schema";
import { eq } from "void/db";
import { isBootstrapStaff } from "./admin";
import type { RemyIdEnv } from "./admin";
import { primaryDb } from "./primary-db";
import { requestMemo } from "./request-memo";

/** An address as staff_member keys it (and Better Auth stores it): trimmed, lower-case. */
export function staffKey(email: string): string {
  return email.trim().toLowerCase();
}

const added = requestMemo<boolean>();

/** Whether `email` was added in /admin/users (the D1 primary; ADMIN_EMAILS not consulted). */
export function isAddedStaff(email: string): Promise<boolean> {
  const key = staffKey(email);
  return added.get(key, async () => {
    const row = await primaryDb()
      .select({ email: staffMember.email })
      .from(staffMember)
      .where(eq(staffMember.email, key))
      .get();
    return row !== undefined;
  });
}

/** Forgets this request's answer for `email` (after users.staff.add or users.staff.remove). */
export function forgetStaff(email: string): void {
  added.forget(staffKey(email));
}

/** Whether `email` is staff: in ADMIN_EMAILS, or added in /admin/users. Fails closed on no email. */
export async function isStaff(
  email: string | null | undefined,
  env: RemyIdEnv | undefined,
): Promise<boolean> {
  if (!email?.trim()) {
    return false;
  }
  if (await isBootstrapStaff(email, env)) {
    return true;
  }
  return isAddedStaff(email);
}

/** `isStaff` bound to one request's env, for modules that take the check as an argument. */
export function staffCheck(
  env: RemyIdEnv | undefined,
): (email: string | null | undefined) => Promise<boolean> {
  return (email) => isStaff(email, env);
}
