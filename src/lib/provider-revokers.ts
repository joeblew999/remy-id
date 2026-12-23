// Sign-in providers whose tokens must be revoked when a Remy ID is deleted (plans/identity-lifecycle.md).
// Apple requires it for Sign in with Apple ("revoke tokens when a person deletes their account");
// Google may join later. Deleting an identity (users.delete, account.delete) runs every revoker
// BEFORE it removes the person's `account` rows (they hold the provider tokens a revoke needs).
//
// A revoker is best effort: deletion goes ahead when one throws (the person asked to be deleted;
// a provider outage must not keep their data), and the outcome is returned and audited.
//
// A token the provider did not revoke is queued (src/lib/provider-revocations.ts) before the purge,
// and the 5-minute cron retries it for 24 hours.
//
// To add one: import its function here and append an entry. A revoke resolves when the provider has
// been told (or when the person has no tokens with it) and throws on failure.
import type { D1DatabaseLike, RemyIdEnv } from "./admin";
import { revokeAppleForUser } from "./apple";
import { devProviderFetch, devProviders } from "./dev-providers";
import { queueProviderRevocation } from "./provider-revocations";
import { DELIVERY_RETRY_HOURS } from "./security-event-types";

export interface ProviderRevoker {
  /** Better Auth provider id (account.providerId), e.g. "apple", "google". */
  provider: string;
  /** For audit details and results: "Apple". */
  label: string;
  revoke: (
    db: D1DatabaseLike,
    userId: string,
    env: RemyIdEnv | undefined,
    person: RevokeContext,
  ) => Promise<void>;
}

/** Who is being deleted, and the request that deletes them (local dev: fake providers). */
export interface RevokeContext {
  email: string | null;
  requestUrl?: string | null;
}

/** Every provider revoker, in the order they run. */
export const PROVIDER_REVOKERS: ReadonlyArray<ProviderRevoker> = [
  {
    // Every Apple refresh token Remy ID holds for the person (web: Services ID; apps: their bundle
    // IDs), each with a client secret minted for the client it was issued to (src/lib/apple.ts).
    provider: "apple",
    label: "Apple",
    revoke: async (db, userId, env, person) => {
      let queued = 0;
      let unqueued = "";
      try {
        // Local dev with `bun run fake:providers`: the fake Apple, with its key.
        const dev = await devProviders(db, person.requestUrl);
        await revokeAppleForUser(db, userId, env, {
          ...(dev?.apple ? { settings: dev.apple, fetch: devProviderFetch(dev) } : null),
          onFailure: async (failure) => {
            try {
              await queueProviderRevocation(db, env, {
                provider: "apple",
                userId,
                email: person.email,
                ...failure,
              });
              queued++;
            } catch (error) {
              unqueued = error instanceof Error ? error.message : String(error);
            }
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const retry = queued > 0 ? `; retrying ${queued} for ${DELIVERY_RETRY_HOURS}h` : "";
        throw new Error(
          `${message}${retry}${unqueued ? `; not kept for a retry: ${unqueued}` : ""}`,
          { cause: error },
        );
      }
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
  person: RevokeContext = { email: null },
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
      await revoker.revoke(db, userId, env, person);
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
