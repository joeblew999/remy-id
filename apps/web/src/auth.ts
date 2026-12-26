import { createRemyAuth } from "@joeblew999/remy-id-client/void";
import type { RemyAuth, SecurityEvent } from "@joeblew999/remy-id-client/void";
import { db, eq } from "void/db";
import { revokedUsers } from "@schema";
import { appTarget } from "../targets";

const cache = new Map<string, RemyAuth>();

export function readBinding(env: unknown, key: string): string | undefined {
  if (typeof env !== "object" || env === null) {
    return undefined;
  }
  const value: unknown = Object.entries(env).find(([k]) => k === key)?.[1];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const REVOKE_EVENTS = ["account-disabled", "account-purged", "identity-merged"];

async function handleSecurityEvent(event: SecurityEvent): Promise<void> {
  if (!event.sub) {
    return;
  }
  const shouldRevoke = event.types.some((t) => REVOKE_EVENTS.some((r) => t.endsWith(`/${r}`)));
  const shouldRestore = event.types.some((t) => t.endsWith("/account-enabled"));

  if (shouldRevoke) {
    const reason = event.types[0] ?? "revoked";
    await db
      .insert(revokedUsers)
      .values({ userSub: event.sub, reason, revokedAt: Date.now() })
      .onConflictDoUpdate({
        target: revokedUsers.userSub,
        set: { reason, revokedAt: Date.now() },
      });
  } else if (shouldRestore) {
    await db.delete(revokedUsers).where(eq(revokedUsers.userSub, event.sub));
  }
}

async function checkRevoked(user: { sub: string; sid: string | null }): Promise<boolean> {
  const rows = await db
    .select({ userSub: revokedUsers.userSub })
    .from(revokedUsers)
    .where(eq(revokedUsers.userSub, user.sub))
    .limit(1);
  return rows.length > 0;
}

export function getAuth(env?: unknown): RemyAuth {
  const fallback = appTarget(readBinding(env, "REMY_APP_TARGET"));
  const issuer = readBinding(env, "REMY_ID_ISSUER") ?? fallback.issuer;
  const audience = readBinding(env, "REMY_ID_AUDIENCE") ?? fallback.audience;
  const clientId = readBinding(env, "REMY_ID_CLIENT_ID") ?? fallback.clientId;
  const key = `${issuer}|${audience}|${clientId}`;
  let auth = cache.get(key);
  if (!auth) {
    auth = createRemyAuth({
      issuer,
      audience,
      clientId,
      onSecurityEvent: handleSecurityEvent,
      isRevoked: checkRevoked,
    });
    cache.set(key, auth);
  }
  return auth;
}
