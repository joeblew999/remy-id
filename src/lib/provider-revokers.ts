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
import { accountTable } from "@auth-schema";
import { eq } from "void/db";
import type { RemyIdEnv } from "./admin";
import { revokeAppleForUser } from "./apple";
import { devProviderFetch, devProviders } from "./dev-providers";
import { primaryDb } from "./primary-db";
import { queueProviderRevocation } from "./provider-revocations";
import { DELIVERY_RETRY_HOURS } from "./security-event-types";

export interface ProviderRevoker {
  /** Better Auth provider id (account.providerId), e.g. "apple", "google". */
  provider: string;
  /** For audit details and results: "Apple". */
  label: string;
  revoke: (userId: string, env: RemyIdEnv | undefined, person: RevokeContext) => Promise<void>;
}

/** Who is being deleted, and the request that deletes them (local dev: fake providers). */
export interface RevokeContext {
  email: string | null;
  requestUrl?: string | null;
}

/** One Apple link to revoke (a disconnect), instead of every Apple token the person has. */
export interface AppleLinkTarget {
  /** The `account` row's id. */
  accountRowId: string;
  /** Also the apps' per-client Apple tokens (it is the person's only Apple link). */
  grants: boolean;
}

/**
 * Every Apple refresh token Remy ID holds for the person (web: Services ID; apps: their bundle IDs),
 * or only one link's, each with a client secret minted for the client it was issued to
 * (src/lib/apple.ts). A token Apple did not revoke is queued for the cron before this throws.
 */
async function revokeApple(
  userId: string,
  env: RemyIdEnv | undefined,
  person: RevokeContext,
  link?: AppleLinkTarget,
): Promise<void> {
  let queued = 0;
  let unqueued = "";
  try {
    // Local dev with `bun run fake:providers`: the fake Apple, with its key.
    const dev = await devProviders(person.requestUrl);
    await revokeAppleForUser(userId, env, {
      ...(dev?.apple ? { settings: dev.apple, fetch: devProviderFetch(dev) } : null),
      ...(link ? { link } : null),
      onFailure: async (failure) => {
        try {
          await queueProviderRevocation(env, {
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
    throw new Error(`${message}${retry}${unqueued ? `; not kept for a retry: ${unqueued}` : ""}`, {
      cause: error,
    });
  }
}

/** Every provider revoker, in the order they run. */
export const PROVIDER_REVOKERS: ReadonlyArray<ProviderRevoker> = [
  {
    provider: "apple",
    label: "Apple",
    revoke: (userId, env, person) => revokeApple(userId, env, person),
  },
];

export interface ProviderRevokeOutcome {
  provider: string;
  label: string;
  ok: boolean;
  /** Why the revoke failed (clipped), or null. */
  error: string | null;
}

/**
 * Runs each revoker for a person who has an account row with that provider. The links are read on
 * the primary: Better Auth writes them, and a link missed here keeps its provider token.
 */
export async function revokeProviders(
  userId: string,
  env: RemyIdEnv | undefined,
  revokers: ReadonlyArray<ProviderRevoker> = PROVIDER_REVOKERS,
  person: RevokeContext = { email: null },
): Promise<Array<ProviderRevokeOutcome>> {
  if (revokers.length === 0) {
    return [];
  }
  const rows = await primaryDb()
    .selectDistinct({ providerId: accountTable.providerId })
    .from(accountTable)
    .where(eq(accountTable.userId, userId));
  const linked = new Set(rows.map((row) => row.providerId));
  const outcomes: Array<ProviderRevokeOutcome> = [];
  for (const revoker of revokers) {
    if (!linked.has(revoker.provider)) {
      continue;
    }
    try {
      await revoker.revoke(userId, env, person);
      outcomes.push({ provider: revoker.provider, label: revoker.label, ok: true, error: null });
    } catch (error) {
      outcomes.push({
        provider: revoker.provider,
        label: revoker.label,
        ok: false,
        error: clipError(error),
      });
    }
  }
  return outcomes;
}

function clipError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 200 ? `${message.slice(0, 199)}…` : message;
}

/**
 * account.methods.disconnect of an Apple link: Apple is asked to revoke that link's tokens (Remy ID
 * then leaves the person's Apple Account settings), best effort, with a failed revoke queued for the
 * cron's retries, as when an identity is deleted. Run BEFORE the `account` row is deleted.
 */
export async function revokeAppleLink(
  userId: string,
  env: RemyIdEnv | undefined,
  person: RevokeContext,
  link: AppleLinkTarget,
): Promise<ProviderRevokeOutcome> {
  try {
    await revokeApple(userId, env, person, link);
    return { provider: "apple", label: "Apple", ok: true, error: null };
  } catch (error) {
    return { provider: "apple", label: "Apple", ok: false, error: clipError(error) };
  }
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
