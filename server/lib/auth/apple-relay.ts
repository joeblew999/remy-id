// Apple private relay addresses whose forwarding the person turned off (`apple_relay_off`,
// src/db/schema/apple-relay.ts), on Void's `db`. Apple's `email-disabled` notification adds a row
// and `email-enabled` removes it (src/lib/apple-notifications.ts); /account reads them to tell
// whether email codes are still a way in (src/lib/account-methods.ts). The rows follow the Apple
// link: a disconnect deletes its row, a merge moves it, and deleting the identity deletes them
// (in identity-lifecycle's purge batch).
import { appleRelayOff } from "@schema";
import { db, eq } from "void/db";

export interface RelayOff {
  appleSub: string;
  email: string;
  since: number;
}

/** Records Apple's email-disabled (forwarding: false) or email-enabled (true) for an Apple link. */
export async function recordRelayForwarding(
  input: { appleSub: string; userId: string; email: string | null; forwarding: boolean },
  now: number = Date.now(),
): Promise<void> {
  if (input.forwarding) {
    await db.delete(appleRelayOff).where(eq(appleRelayOff.appleSub, input.appleSub));
    return;
  }
  const row = {
    userId: input.userId,
    email: (input.email ?? "").trim().toLowerCase(),
    since: now,
  };
  await db
    .insert(appleRelayOff)
    .values({ appleSub: input.appleSub, ...row })
    .onConflictDoUpdate({ target: appleRelayOff.appleSub, set: row });
}

/** The person's relay addresses that Apple stopped forwarding (none when they can't be read). */
export async function relayForwardingOff(userId: string): Promise<Array<RelayOff>> {
  try {
    const rows = await db
      .select({
        appleSub: appleRelayOff.appleSub,
        email: appleRelayOff.email,
        since: appleRelayOff.since,
      })
      .from(appleRelayOff)
      .where(eq(appleRelayOff.userId, userId));
    return rows.map((row) => ({ ...row, since: Number(row.since) }));
  } catch {
    return [];
  }
}

/** Forgets one Apple link's relay state (it was disconnected). Best effort. */
export async function forgetRelayLink(appleSub: string): Promise<void> {
  try {
    await db.delete(appleRelayOff).where(eq(appleRelayOff.appleSub, appleSub));
  } catch {
    // Nothing to keep the disconnect from finishing: the row only shapes /account's hints.
  }
}

/** Moves an identity's relay state to the identity its Apple links moved to (users.merge). */
export async function moveRelayState(fromUserId: string, toUserId: string): Promise<void> {
  try {
    await db
      .update(appleRelayOff)
      .set({ userId: toUserId })
      .where(eq(appleRelayOff.userId, fromUserId));
  } catch {
    // Nothing to keep the merge from finishing: the row only shapes /account's hints.
  }
}
