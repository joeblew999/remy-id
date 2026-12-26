// The `staff` claim (plans/product.md stage 7): whether the person is on this Remy ID's staff
// (src/lib/staff.ts isStaff: ADMIN_EMAILS or added in /admin/users). Only first-party clients get it (client_policy.firstParty, src/lib/policy.ts): an
// outside app should not learn who administers Remy ID. Clients registered before the flag were
// marked first party by its migration, so no existing app changed; new ones start without it.
//
// The ID token gets it from an oauth-provider extension (it is handed the client); userinfo from
// customUserInfoClaims, by the access token's client id (src/auth.ts), so userinfo loads no client.
// Fail closed: a policy that can't be read sends no claim.
import type { OAuthProviderExtension } from "@better-auth/oauth-provider";
import type { JWTPayload } from "jose";
import type { RemyIdEnv } from "./admin";
import { readClientFirstParty } from "./policy";
import { isStaff } from "./staff";

/** `{ staff }` for a first-party client, else nothing at all. */
export async function staffClaimFor(
  clientId: string | null | undefined,
  email: string | null | undefined,
  env: RemyIdEnv | undefined,
): Promise<{ staff?: boolean }> {
  if (!(await readClientFirstParty(clientId))) {
    return {};
  }
  return { staff: await isStaff(email, env) };
}

/** The client id an access token was issued to (userinfo's `jwt`: introspected or verified). */
export function tokenClientId(jwt: JWTPayload): string | null {
  const id = jwt.client_id ?? jwt.azp;
  return typeof id === "string" && id ? id : null;
}

/** The ID token's `staff`, for first-party clients only. */
export function staffClaim(env: RemyIdEnv | undefined): OAuthProviderExtension {
  return {
    claims: {
      idToken: async ({ user, client }) =>
        user ? staffClaimFor(client.clientId, user.email, env) : {},
    },
  };
}
