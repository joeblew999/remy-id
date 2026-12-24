// Sign in with Apple, the parts that read and write D1, on Void's `db` (plans/typed-data.md):
// revoking every token a person has (`revokeAppleForUser`: Apple requires it when someone deletes
// their account, and identity-lifecycle's delete path calls it) and the notifications' replay store
// (`d1AppleReplayStore`). Everything without the database (settings, client secret, probes, one
// token's revoke, notifications) is src/lib/apple-protocol.ts, re-exported here; the CLI and the
// public config import that module, never this one.
import { accountTable } from "@auth-schema";
import { appleGrant, appleNotice } from "@schema";
import { symmetricDecrypt } from "better-auth/crypto";
import { and, eq, lt } from "void/db";
import {
  APPLE_NOTICE_MAX_AGE_SECONDS,
  APPLE_PROVIDER_ID,
  appleClientSecret,
  idTokenAudience,
  missingAppleSettings,
  readAppleSettings,
  revokeAppleToken,
} from "./apple-protocol";
import type {
  AppleFetch,
  AppleReplayStore,
  AppleSettings,
  AppleTokenTypeHint,
} from "./apple-protocol";
import { primaryDb } from "./primary-db";
import { readStringProp } from "./setup-spec";

export * from "./apple-protocol";

// ── Revoking a person's tokens ───────────────────────────────────────────────────
//
// What Better Auth keeps (1.7.31, `account` table, providerId "apple"): after the web flow
// (/api/auth/callback/apple) it stores Apple's access_token (lives an hour), refresh_token (no
// expiry; Apple can still invalidate it) and id_token. After a phone's native button
// (POST /sign-in/social with idToken) it stores the id_token and an access token only if the app
// sent one: the refresh token in that request body is dropped. So: revoke the refresh token when
// there is one, else the access token (useless once expired), else there is nothing Apple can
// revoke (the native app should send its authorization code so Remy ID can exchange it; see
// plans/mobile-sign-in.md). Tokens are plaintext unless `account.encryptOAuthTokens` is on, in
// which case Better Auth encrypted them with BETTER_AUTH_SECRET; both are read here.
// The client_id that obtained the tokens is the stored id_token's `aud` (the Services ID for web
// sign-in, a bundle ID for a phone); Apple only revokes with that client_id and a secret for it.
// The rows are read from the primary: a lagging replica could miss a token just stored.

function looksEncrypted(token: string): boolean {
  return token.startsWith("$ba$") || (token.length % 2 === 0 && /^[0-9a-f]+$/i.test(token));
}

/** A token as Better Auth stored it: decrypted when `encryptOAuthTokens` encrypted it. */
async function storedToken(value: string | null, authSecret: string): Promise<string | null> {
  const token = value?.trim();
  if (!token) {
    return null;
  }
  if (!authSecret || !looksEncrypted(token)) {
    return token;
  }
  try {
    return await symmetricDecrypt({ key: authSecret, data: token });
  } catch {
    return token;
  }
}

export interface AppleRevokeResult {
  /** Apple accounts whose token Apple was asked to revoke. */
  revoked: number;
  /** Apple accounts with no token Apple could revoke (a native sign-in that kept none). */
  skipped: number;
}

/** One token Apple did not revoke: what the retry queue (src/lib/provider-revocations.ts) keeps. */
export interface AppleRevokeFailure {
  clientId: string;
  token: string;
  tokenTypeHint: AppleTokenTypeHint;
  error: string;
}

export interface AppleRevokeDeps {
  fetch?: AppleFetch;
  now?: number;
  /** Settings to use instead of the env's (tests). */
  settings?: AppleSettings;
  /**
   * Called for each token Apple did not revoke, before revokeAppleForUser throws: the delete path
   * queues it for the cron's retries (the purge then deletes the rows the token came from).
   */
  onFailure?: (failure: AppleRevokeFailure) => Promise<void>;
  /**
   * Only one Apple link (account.methods.disconnect): that `account` row's token, and the apps'
   * per-client tokens (`apple_grant`) only when `grants` (it is the person's only Apple link: the
   * grants carry no Apple user id, so with two links they can't be told apart).
   */
  link?: { accountRowId: string; grants: boolean };
}

/**
 * Tells Apple to revoke every Sign in with Apple token a person's `account` rows hold. Resolves
 * when Apple was told (or there was nothing to revoke); throws when Apple refused or isn't set up,
 * which identity-lifecycle records as "could not revoke Apple sign-in" and deletes anyway. The
 * delete path calls it through PROVIDER_REVOKERS (src/lib/provider-revokers.ts) BEFORE it removes
 * the rows.
 */
export async function revokeAppleForUser(
  userId: string,
  env?: unknown,
  deps: AppleRevokeDeps = {},
): Promise<AppleRevokeResult> {
  const rows = await primaryDb()
    .select({
      accessToken: accountTable.accessToken,
      refreshToken: accountTable.refreshToken,
      idToken: accountTable.idToken,
    })
    .from(accountTable)
    .where(
      and(
        eq(accountTable.userId, userId),
        eq(accountTable.providerId, APPLE_PROVIDER_ID),
        deps.link ? eq(accountTable.id, deps.link.accountRowId) : undefined,
      ),
    );
  const grants = !deps.link || deps.link.grants ? await appleGrantRows(userId) : [];
  if (rows.length === 0 && grants.length === 0) {
    return { revoked: 0, skipped: 0 };
  }
  const authSecret = readStringProp(env, "BETTER_AUTH_SECRET");
  // One revoke per token, with the client_id that obtained it.
  // (A token Apple refuses or can't be reached for goes to deps.onFailure, then this throws.)
  const targets = new Map<string, { clientId: string | null; hint: AppleTokenTypeHint }>();
  let skipped = 0;
  for (const row of rows) {
    const refresh = await storedToken(row.refreshToken, authSecret);
    const access = refresh ? null : await storedToken(row.accessToken, authSecret);
    const token = refresh ?? access;
    if (token) {
      targets.set(token, {
        clientId: idTokenAudience(row.idToken),
        hint: refresh ? "refresh_token" : "access_token",
      });
    } else if (!grants.length) {
      skipped++;
    }
  }
  for (const grant of grants) {
    const token = await storedToken(grant.refreshToken, authSecret);
    if (token) {
      targets.set(token, { clientId: grant.appleClientId, hint: "refresh_token" });
    }
  }
  if (targets.size === 0) {
    return { revoked: 0, skipped };
  }
  const settings = deps.settings ?? readAppleSettings(env);
  if (!settings) {
    throw new Error(
      `Sign in with Apple is not set up on this server (missing ${missingAppleSettings(env).join(", ")}), so Apple can't be asked to revoke.`,
    );
  }
  let revoked = 0;
  const failures: Array<string> = [];
  for (const [token, target] of targets) {
    const clientId = target.clientId ?? settings.servicesId;
    try {
      await revokeAppleToken(
        {
          clientId,
          clientSecret: await appleClientSecret(settings, clientId, deps.now),
          token,
          tokenTypeHint: target.hint,
        },
        deps.fetch,
      );
      revoked++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(message);
      await deps.onFailure?.({ clientId, token, tokenTypeHint: target.hint, error: message });
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join("; "));
  }
  return { revoked, skipped };
}

/**
 * The per-client Apple refresh tokens plans/mobile-sign-in.md keeps in `apple_grant (userId,
 * appleClientId, refreshToken, updatedAt)`: Better Auth's account row holds only the latest sign-in's
 * tokens, and the web and every app share one row (Apple's user id is team-wide). The
 * token-exchange grant writes them (src/lib/token-exchange.ts); the purge deletes them.
 */
async function appleGrantRows(
  userId: string,
): Promise<Array<{ appleClientId: string; refreshToken: string | null }>> {
  try {
    return await primaryDb()
      .select({ appleClientId: appleGrant.appleClientId, refreshToken: appleGrant.refreshToken })
      .from(appleGrant)
      .where(eq(appleGrant.userId, userId));
  } catch {
    return [];
  }
}

// ── The notifications' replay store ──────────────────────────────────────────────

/**
 * Replay store in D1 (`apple_notice`, in @schema), on the primary: a lagging replica must never let
 * a notice through twice. Ids older than the max age (plus a day) are pruned as new ones arrive:
 * verifyAppleNotification refuses those notices on age alone.
 */
export function d1AppleReplayStore(now: () => number = Date.now): AppleReplayStore {
  return {
    async remember(jti, issuedAt) {
      const at = now();
      const db = primaryDb();
      const [, inserted] = await db.batch([
        db
          .delete(appleNotice)
          .where(lt(appleNotice.receivedAt, at - (APPLE_NOTICE_MAX_AGE_SECONDS + 86_400) * 1000)),
        db
          .insert(appleNotice)
          .values({ jti, issuedAt, receivedAt: at })
          .onConflictDoNothing({ target: appleNotice.jti })
          .returning({ jti: appleNotice.jti }),
      ]);
      return inserted.length > 0;
    },
  };
}
