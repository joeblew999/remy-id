// users.merge (plans/mobile-sign-in.md, "One person, several sign-in methods"): staff merge two
// Remy IDs of one person into one. Identity only (AGENTS.md): Remy ID moves the sign-in methods and
// deletes the merged identity; every app that knew the merged `sub` is told (`identity-merged`, a
// Remy ID event, with `into` = the kept `sub`) and merges its own data by its own rules.
//
// Steps, in this order (each reruns safely if a later one fails, like the purge):
//   1. Refusals: the same identity twice; the merged one in ADMIN_EMAILS (merging deletes it); either
//      one disabled, unless staff confirmed exactly that (`includeDisabled`, the second step).
//   2. The notices are signed (nothing is written if that fails).
//   3. The merged identity's provider links move to the kept one (Apple links keep their tokens, and
//      the apps' per-client Apple tokens move with them), as do the apps it registered and its
//      Apple relay state.
//   4. The apps that knew it are remembered for the kept one (the union of user_client_link, plus
//      its consents and tokens), so later notices about the kept identity reach them.
//   5. It is deleted as purgeIdentity deletes (its sessions, app tokens and consents with it), with no
//      Apple revoke: its Apple links moved.
//   6. The notices are queued; the merge is audited (user.merged) with both addresses and ids.
import { AdminError, isAdminEmail } from "./admin";
import { AUDIT_ACTIONS, userMergeBlockerText } from "./admin-catalog";
import { moveRelayState } from "./apple-relay";
import { logAudit } from "./audit";
import {
  findUser,
  isUserDisabled,
  noticeDetail,
  planNotices,
  purgeIdentity,
  sendNotices,
} from "./identity-lifecycle";
import type { LifecycleDeps, PurgedRows } from "./identity-lifecycle";
import { ensureSecurityEventTables, noticeSummary } from "./security-events";
import type { NoticeSummary } from "./security-events";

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

async function changed(
  deps: LifecycleDeps,
  sql: string,
  ...values: Array<unknown>
): Promise<number> {
  const res = await deps.db
    .prepare(sql)
    .bind(...values)
    .all<{ id: string }>();
  return res.results?.length ?? 0;
}

export async function mergeUsers(
  deps: LifecycleDeps,
  input: MergeUsersInput,
): Promise<MergeUsersResult> {
  const { db } = deps;
  if (input.keepUserId === input.mergeUserId) {
    throw new AdminError(400, userMergeBlockerText({ same: true }) ?? "");
  }
  const keep = await findUser(db, input.keepUserId);
  const merge = await findUser(db, input.mergeUserId);
  const blocker = userMergeBlockerText({
    same: false,
    keep: { email: keep.email, disabled: await isUserDisabled(db, keep.id) },
    merge: {
      email: merge.email,
      disabled: await isUserDisabled(db, merge.id),
      isAdmin: await isAdminEmail(merge.email, deps.env),
    },
    includeDisabled: input.includeDisabled === true,
  });
  if (blocker) {
    throw new AdminError(400, blocker);
  }
  const prepared = await planNotices(deps, merge, "identity-merged", keep.id);
  await ensureSecurityEventTables(db);
  const now = deps.now ?? Date.now();

  const links = await changed(
    deps,
    "UPDATE account SET userId = ? WHERE userId = ? RETURNING id",
    keep.id,
    merge.id,
  );
  // The apps' per-client Apple tokens: the kept identity's newer one wins where both used the
  // same app with Apple (the other stays with the merged identity and goes with it).
  await db
    .prepare(
      `INSERT INTO apple_grant (userId, appleClientId, refreshToken, updatedAt)
       SELECT ?1, appleClientId, refreshToken, updatedAt FROM apple_grant WHERE userId = ?2
       ON CONFLICT(userId, appleClientId) DO UPDATE SET refreshToken = excluded.refreshToken,
         updatedAt = excluded.updatedAt
       WHERE excluded.updatedAt > apple_grant.updatedAt`,
    )
    .bind(keep.id, merge.id)
    .run();
  await db.prepare("DELETE FROM apple_grant WHERE userId = ?").bind(merge.id).run();
  await moveRelayState(db, merge.id, keep.id);
  const apps = await changed(
    deps,
    "UPDATE oauthClient SET userId = ? WHERE userId = ? RETURNING id",
    keep.id,
    merge.id,
  );
  await db
    .prepare(
      `INSERT INTO user_client_link (userId, clientId, firstSeenAt, lastSeenAt)
       SELECT ?1, k.clientId, MIN(k.firstSeenAt), MAX(k.lastSeenAt) FROM (
         SELECT clientId, firstSeenAt, lastSeenAt FROM user_client_link WHERE userId = ?2
         UNION ALL SELECT clientId, ?3, ?3 FROM oauthConsent WHERE userId = ?2
         UNION ALL SELECT clientId, ?3, ?3 FROM oauthAccessToken WHERE userId = ?2
         UNION ALL SELECT clientId, ?3, ?3 FROM oauthRefreshToken WHERE userId = ?2
       ) k WHERE k.clientId IN (SELECT clientId FROM oauthClient)
       GROUP BY k.clientId
       ON CONFLICT(userId, clientId) DO UPDATE SET
         firstSeenAt = min(user_client_link.firstSeenAt, excluded.firstSeenAt),
         lastSeenAt = max(user_client_link.lastSeenAt, excluded.lastSeenAt)`,
    )
    .bind(keep.id, merge.id, now)
    .run();

  const removed = await purgeIdentity(db, merge);
  await sendNotices(deps, prepared);
  const summary = noticeSummary(prepared);
  await logAudit(db, {
    action: AUDIT_ACTIONS.userMerged,
    actorEmail: input.actorEmail,
    target: keep.email,
    detail: `Merged ${merge.email} (id ${merge.id}) into ${keep.email} (id ${keep.id}): moved ${plural(links, "sign-in link")}, removed ${plural(removed.sessions, "session")} and ${plural(removed.consents, "consent")}; ${noticeDetail(summary)}`,
    meta: deps.meta,
  });
  return {
    ok: true,
    kept: { userId: keep.id, email: keep.email },
    merged: { userId: merge.id, email: merge.email },
    links,
    apps,
    sessions: removed.sessions,
    accessTokens: removed.accessTokens,
    refreshTokens: removed.refreshTokens,
    consents: removed.consents,
    ...summary,
  };
}
