// The signed-in person's own profile, for /account (oRPC `account.profile.*`). Every write is
// scoped to the caller's user id. Better Auth reads the user row from D1 on every request (no
// cookie cache, no hooks on user updates here), so a plain UPDATE is what its own update-user
// endpoint would do; that endpoint is closed (src/auth.ts disabledPaths) so this is the one way.
import { userTable } from "@auth-schema";
import { db, eq } from "void/db";
import { AdminError } from "../admin/admin";

/** Saves the caller's display name (already trimmed and 1–100 characters by the contract). */
export async function updateOwnName(
  userId: string,
  name: string,
  now: number = Date.now(),
): Promise<{ ok: true; name: string }> {
  const updated = await db
    .update(userTable)
    .set({ name, updatedAt: new Date(now) })
    .where(eq(userTable.id, userId))
    .returning({ id: userTable.id });
  if (updated.length === 0) {
    throw new AdminError(404, "Account not found");
  }
  return { ok: true, name };
}
