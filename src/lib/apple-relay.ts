// Apple private relay addresses whose forwarding the person turned off (`apple_relay_off`,
// src/db/schema/apple-relay.ts). Apple's `email-disabled` notification adds a row and
// `email-enabled` removes it (src/lib/apple-notifications.ts); /account reads them to tell whether
// email codes are still a way in (src/lib/account-methods.ts). The rows follow the Apple link: a
// disconnect deletes its row, a merge moves it, deleting the identity deletes them.
import type { D1DatabaseLike } from "./admin";

export interface RelayOff {
  appleSub: string;
  email: string;
  since: number;
}

/** Records Apple's email-disabled (forwarding: false) or email-enabled (true) for an Apple link. */
export async function recordRelayForwarding(
  db: D1DatabaseLike,
  input: { appleSub: string; userId: string; email: string | null; forwarding: boolean },
  now: number = Date.now(),
): Promise<void> {
  if (input.forwarding) {
    await db.prepare("DELETE FROM apple_relay_off WHERE appleSub = ?").bind(input.appleSub).run();
    return;
  }
  await db
    .prepare(
      `INSERT INTO apple_relay_off (appleSub, userId, email, since) VALUES (?, ?, ?, ?)
       ON CONFLICT(appleSub) DO UPDATE SET userId = excluded.userId, email = excluded.email,
         since = excluded.since`,
    )
    .bind(input.appleSub, input.userId, (input.email ?? "").trim().toLowerCase(), now)
    .run();
}

/** The person's relay addresses that Apple stopped forwarding (none before the migration). */
export async function relayForwardingOff(
  db: D1DatabaseLike,
  userId: string,
): Promise<Array<RelayOff>> {
  try {
    const res = await db
      .prepare("SELECT appleSub, email, since FROM apple_relay_off WHERE userId = ?")
      .bind(userId)
      .all<RelayOff>();
    return (res.results ?? []).map((row) => ({ ...row, since: Number(row.since) }));
  } catch {
    return [];
  }
}

/** Forgets one Apple link's relay state (it was disconnected). */
export async function forgetRelayLink(db: D1DatabaseLike, appleSub: string): Promise<void> {
  try {
    await db.prepare("DELETE FROM apple_relay_off WHERE appleSub = ?").bind(appleSub).run();
  } catch {
    // Before the migration that adds the table: nothing was recorded.
  }
}

/** Forgets every relay state of an identity (it is being deleted). */
export async function forgetRelayState(db: D1DatabaseLike, userId: string): Promise<void> {
  try {
    await db.prepare("DELETE FROM apple_relay_off WHERE userId = ?").bind(userId).run();
  } catch {
    // Before the migration that adds the table: nothing was recorded.
  }
}

/** Moves an identity's relay state to the identity its Apple links moved to (users.merge). */
export async function moveRelayState(
  db: D1DatabaseLike,
  fromUserId: string,
  toUserId: string,
): Promise<void> {
  try {
    await db
      .prepare("UPDATE apple_relay_off SET userId = ? WHERE userId = ?")
      .bind(toUserId, fromUserId)
      .run();
  } catch {
    // Before the migration that adds the table: nothing was recorded.
  }
}
