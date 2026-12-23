// The signed-in person's own profile, for /account (oRPC `account.profile.*`). Every write is
// scoped to the caller's user id. Better Auth reads the user row from D1 on every request (no
// cookie cache, no hooks on user updates here), so a plain UPDATE is what its own update-user
// endpoint would do; that endpoint is closed (src/auth.ts disabledPaths) so this is the one way.
import { AdminError } from "./admin";
import type { D1DatabaseLike } from "./admin";

/** Saves the caller's display name (already trimmed and 1–100 characters by the contract). */
export async function updateOwnName(
  db: D1DatabaseLike,
  userId: string,
  name: string,
  now: number = Date.now(),
): Promise<{ ok: true; name: string }> {
  const res = await db
    .prepare('UPDATE "user" SET name = ?, updatedAt = ? WHERE id = ? RETURNING id')
    .bind(name, now, userId)
    .all<{ id: string }>();
  if ((res.results?.length ?? 0) === 0) {
    throw new AdminError(404, "Account not found");
  }
  return { ok: true, name };
}
