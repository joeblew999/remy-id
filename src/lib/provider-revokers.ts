// Sign-in providers whose tokens must be revoked when a Remy ID is deleted (plans/identity-lifecycle.md).
// Apple requires it for Sign in with Apple ("revoke tokens when a person deletes their account");
// Google may join later. Deleting an identity (users.delete, account.delete) runs every revoker
// BEFORE it removes the person's `account` rows (they hold the provider tokens a revoke needs).
//
// A revoker is best effort: deletion goes ahead when one throws (the person asked to be deleted;
// a provider outage must not keep their data), and the outcome is returned and audited.
//
// To add one: import its function here and append an entry. A revoke resolves when the provider has
// been told (or when the person has no tokens with it) and throws on failure.
import type { D1DatabaseLike, RemyIdEnv } from "./admin";
import { revokeAppleForUser } from "./apple";

export interface ProviderRevoker {
  /** Better Auth provider id (account.providerId), e.g. "apple", "google". */
  provider: string;
  /** For audit details and results: "Apple". */
  label: string;
  revoke: (db: D1DatabaseLike, userId: string, env: RemyIdEnv | undefined) => Promise<void>;
}

/** Every provider revoker, in the order they run. */
export const PROVIDER_REVOKERS: ReadonlyArray<ProviderRevoker> = [
  {
    // Every Apple refresh token Remy ID holds for the person (web: Services ID; apps: their bundle
    // IDs), each with a client secret minted for the client it was issued to (src/lib/apple.ts).
    provider: "apple",
    label: "Apple",
    revoke: async (db, userId, env) => {
      await revokeAppleForUser(db, userId, env);
    },
  },
];

export interface ProviderRevokeOutcome {
  provider: string;
  label: string;
  ok: boolean;
  /** Why the revoke failed (clipped), or null. */
  error: string | null;
}

/** Runs each revoker for a person who has an account row with that provider. */
export async function revokeProviders(
  db: D1DatabaseLike,
  userId: string,
  env: RemyIdEnv | undefined,
  revokers: ReadonlyArray<ProviderRevoker> = PROVIDER_REVOKERS,
): Promise<Array<ProviderRevokeOutcome>> {
  if (revokers.length === 0) {
    return [];
  }
  const res = await db
    .prepare("SELECT DISTINCT providerId FROM account WHERE userId = ?")
    .bind(userId)
    .all<{ providerId: string }>();
  const linked = new Set((res.results ?? []).map((row) => row.providerId));
  const outcomes: Array<ProviderRevokeOutcome> = [];
  for (const revoker of revokers) {
    if (!linked.has(revoker.provider)) {
      continue;
    }
    try {
      await revoker.revoke(db, userId, env);
      outcomes.push({ provider: revoker.provider, label: revoker.label, ok: true, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcomes.push({
        provider: revoker.provider,
        label: revoker.label,
        ok: false,
        error: message.length > 200 ? `${message.slice(0, 199)}…` : message,
      });
    }
  }
  return outcomes;
}

/** "; revoked Apple sign-in; could not revoke Google sign-in (timeout)" for audit details. */
export function providerRevokeDetail(outcomes: ReadonlyArray<ProviderRevokeOutcome>): string {
  return outcomes
    .map((outcome) =>
      outcome.ok
        ? `; revoked ${outcome.label} sign-in`
        : `; could not revoke ${outcome.label} sign-in (${outcome.error ?? "unknown error"})`,
    )
    .join("");
}
