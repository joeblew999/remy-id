// users.merge (plans/mobile-sign-in.md, "One person, several sign-in methods"): staff merge two
// Remy IDs of one person into one. Identity only (AGENTS.md): Remy ID moves the sign-in methods and
// deletes the merged identity; every app that knew the merged `sub` is told (`identity-merged`, a
// Remy ID event, with `into` = the kept `sub`) and merges its own data by its own rules.
//
// Steps, in this order (each reruns safely if a later one fails, like the purge):
//   1. Refusals: the same identity twice; the merged one in ADMIN_EMAILS (merging deletes it); either
//      one disabled, unless staff confirmed exactly that (`includeDisabled`, the second step).
//   2. The notices are signed (nothing is written if that fails).
//   3. One batch (all or nothing): the merged identity's provider links move to the kept one (Apple
//      links keep their tokens, and the apps' per-client Apple tokens move with them), as do the
//      apps it registered; and the apps that knew it are remembered for the kept one (the union of
//      user_client_link, plus its consents and tokens), so later notices about the kept identity
//      reach them. Then its Apple relay state moves (src/lib/apple-relay.ts).
//   4. It is deleted as purgeIdentity deletes (its sessions, app tokens and consents with it), with no
//      Apple revoke: its Apple links moved.
//   5. The notices are queued; the merge is audited (user.merged) with both addresses and ids.
//
// On Void's `db` (plans/typed-data.md); findUser and isUserDisabled read the D1 primary.
import {
  accountTable,
  passkeyTable,
  oauthAccessTokenTable,
  oauthClientTable,
  oauthConsentTable,
  oauthRefreshTokenTable,
} from "@auth-schema";
import { appleGrant, userClientLink } from "@schema";
import { db, eq, inArray, max, min, sql } from "void/db";
import type { AnyColumn, SQL } from "void/db";
import { noticeLocale, tellPerson } from "./account-notices";
import { AdminError, isBootstrapStaff } from "../admin/admin";
import { AUDIT_ACTIONS, userMergeBlockerText } from "../admin/admin-catalog";
import { moveRelayState } from "../auth/apple-relay";
import { recordAudit } from "../admin/audit";
import {
  findUser,
  isUserDisabled,
  noticeDetail,
  planNotices,
  purgeIdentity,
  sendNotices,
} from "./identity-lifecycle";
import type { LifecycleDeps, PurgedRows, UserRow } from "./identity-lifecycle";
import { noticeSummary } from "../auth/security-events";
import type { NoticeSummary } from "../auth/security-events";

export interface MergeUsersInput {
  keepUserId: string;
  mergeUserId: string;
  /** Staff confirmed merging although one of the two is disabled (the second step). */
  includeDisabled?: boolean;
  actorEmail: string | null;
}

export interface MergeUsersResult extends NoticeSummary, Omit<PurgedRows, "accounts"> {
  ok: true;
  kept: { userId: string; email: string };
  merged: { userId: string; email: string };
  /** Sign-in links (Google, Apple) moved to the kept identity. */
  links: number;
  /** Apps the merged identity had registered, now the kept one's. */
  apps: number;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** `excluded.<column>` in an upsert: the value the conflicting insert carried. */
function excluded(column: AnyColumn): SQL {
  return sql`excluded.${sql.identifier(column.name)}`;
}

/** The apps' per-client Apple tokens: the kept identity's newer one wins where both used the same
 * app with Apple (the other stays with the merged identity and goes with it). */
function moveAppleGrants(keep: UserRow, merge: UserRow) {
  return db
    .insert(appleGrant)
    .select(
      db
        .select({
          userId: sql<string>`${keep.id}`.as(appleGrant.userId.name),
          appleClientId: appleGrant.appleClientId,
          refreshToken: appleGrant.refreshToken,
          updatedAt: appleGrant.updatedAt,
        })
        .from(appleGrant)
        .where(eq(appleGrant.userId, merge.id)),
    )
    .onConflictDoUpdate({
      target: [appleGrant.userId, appleGrant.appleClientId],
      set: {
        refreshToken: excluded(appleGrant.refreshToken),
        updatedAt: excluded(appleGrant.updatedAt),
      },
      setWhere: sql`${excluded(appleGrant.updatedAt)} > ${appleGrant.updatedAt}`,
    });
}

/** The apps that knew the merged identity (its links, consents and tokens) are remembered for the
 * kept one: first seen the earliest, last seen the latest of either. */
function rememberApps(keep: UserRow, merge: UserRow, now: number) {
  const seen = (
    table: typeof oauthConsentTable | typeof oauthAccessTokenTable | typeof oauthRefreshTokenTable,
  ) =>
    db
      .select({
        clientId: table.clientId,
        firstSeenAt: sql<number>`${now}`,
        lastSeenAt: sql<number>`${now}`,
      })
      .from(table)
      .where(eq(table.userId, merge.id));
  const known = db
    .select({
      clientId: userClientLink.clientId,
      firstSeenAt: userClientLink.firstSeenAt,
      lastSeenAt: userClientLink.lastSeenAt,
    })
    .from(userClientLink)
    .where(eq(userClientLink.userId, merge.id))
    .unionAll(seen(oauthConsentTable))
    .unionAll(seen(oauthAccessTokenTable))
    .unionAll(seen(oauthRefreshTokenTable))
    .as("known");
  return db
    .insert(userClientLink)
    .select(
      db
        .select({
          userId: sql<string>`${keep.id}`.as(userClientLink.userId.name),
          clientId: known.clientId,
          firstSeenAt: min(known.firstSeenAt).as(userClientLink.firstSeenAt.name),
          lastSeenAt: max(known.lastSeenAt).as(userClientLink.lastSeenAt.name),
        })
        .from(known)
        // Apps deleted since (their rows went with them) are not remembered.
        .where(
          inArray(
            known.clientId,
            db.select({ clientId: oauthClientTable.clientId }).from(oauthClientTable),
          ),
        )
        .groupBy(known.clientId),
    )
    .onConflictDoUpdate({
      target: [userClientLink.userId, userClientLink.clientId],
      set: {
        firstSeenAt: sql`min(${userClientLink.firstSeenAt}, ${excluded(userClientLink.firstSeenAt)})`,
        lastSeenAt: sql`max(${userClientLink.lastSeenAt}, ${excluded(userClientLink.lastSeenAt)})`,
      },
    });
}

export async function mergeUsers(
  deps: LifecycleDeps,
  input: MergeUsersInput,
): Promise<MergeUsersResult> {
  if (input.keepUserId === input.mergeUserId) {
    throw new AdminError(400, userMergeBlockerText({ same: true }) ?? "");
  }
  const keep = await findUser(input.keepUserId);
  const merge = await findUser(input.mergeUserId);
  const blocker = userMergeBlockerText({
    same: false,
    keep: { email: keep.email, disabled: await isUserDisabled(keep.id) },
    merge: {
      email: merge.email,
      disabled: await isUserDisabled(merge.id),
      isAdmin: await isBootstrapStaff(merge.email, deps.env),
    },
    includeDisabled: input.includeDisabled === true,
  });
  if (blocker) {
    throw new AdminError(400, blocker);
  }
  const prepared = await planNotices(deps, merge, "identity-merged", keep.id);
  const now = deps.now ?? Date.now();

  const [links, , , apps, , passkeys] = await db.batch([
    db
      .update(accountTable)
      // Moving a link isn't an edit of it: keep its updatedAt (Drizzle would set it to now).
      .set({ userId: keep.id, updatedAt: sql`${accountTable.updatedAt}` })
      .where(eq(accountTable.userId, merge.id))
      .returning({ id: accountTable.id, providerId: accountTable.providerId }),
    moveAppleGrants(keep, merge),
    db.delete(appleGrant).where(eq(appleGrant.userId, merge.id)),
    db
      .update(oauthClientTable)
      .set({ userId: keep.id })
      .where(eq(oauthClientTable.userId, merge.id))
      .returning({ id: oauthClientTable.id }),
    rememberApps(keep, merge, now),
    // The merged person's passkeys sign in to the kept account from now on (src/lib/passkeys.ts).
    db
      .update(passkeyTable)
      .set({ userId: keep.id })
      .where(eq(passkeyTable.userId, merge.id))
      .returning({ id: passkeyTable.id }),
  ]);
  await moveRelayState(merge.id, keep.id);

  // Read while both accounts are there: each email goes in its person's language.
  const [keepLocale, mergeLocale] = await Promise.all([
    noticeLocale(keep.id),
    noticeLocale(merge.id),
  ]);
  const removed = await purgeIdentity(merge);
  await sendNotices(deps, prepared);
  // Both people are told by email, after the response (src/lib/account-notices.ts): the merged
  // address that its account is now the kept one, the kept address which sign-in methods it gained
  // (where a merge done on a false request would be noticed).
  tellPerson({ env: deps.env, now }, mergeLocale, [
    { kind: "merged", to: merge.email, email: merge.email, into: keep.email },
  ]);
  tellPerson({ env: deps.env, now }, keepLocale, [
    ...[...new Set(links.map((link) => link.providerId))].map((provider) => ({
      kind: "method-connected" as const,
      to: keep.email,
      email: keep.email,
      provider,
    })),
    ...(passkeys.length > 0
      ? [{ kind: "passkey-added" as const, to: keep.email, email: keep.email }]
      : []),
  ]);
  const summary = noticeSummary(prepared);
  await recordAudit(deps.audit, {
    action: AUDIT_ACTIONS.userMerged,
    actorEmail: input.actorEmail,
    target: keep.email,
    detail: `Merged ${merge.email} (id ${merge.id}) into ${keep.email} (id ${keep.id}): moved ${plural(links.length, "sign-in link")}${passkeys.length > 0 ? ` and ${plural(passkeys.length, "passkey")}` : ""}, removed ${plural(removed.sessions, "session")} and ${plural(removed.consents, "consent")}; ${noticeDetail(summary)}`,
    meta: deps.meta,
  });
  return {
    ok: true,
    kept: { userId: keep.id, email: keep.email },
    merged: { userId: merge.id, email: merge.email },
    links: links.length,
    apps: apps.length,
    sessions: removed.sessions,
    accessTokens: removed.accessTokens,
    refreshTokens: removed.refreshTokens,
    consents: removed.consents,
    ...summary,
  };
}
