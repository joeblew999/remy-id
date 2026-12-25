// A server-only Better Auth endpoint that checks an OAuth access token with the OAuth provider's
// own validator (JWT signature or opaque row, expiry, revocation, disabled client, ended session)
// and returns its facts (src/lib/bearer.ts). Server-only: no HTTP path reaches it; /api/mcp calls
// `getAuth(c).api.remyVerifyBearer({ body: { token } })`. Takes the provider plugin's resolved
// options, so token hashing and audiences match what the provider issued.
import { getOAuthProviderApi } from "@better-auth/oauth-provider";
import type { OAuthOptions, Scope } from "@better-auth/oauth-provider";
import { disabledUser } from "@schema";
import { createAuthEndpoint } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth";
import { eq } from "void/db";
import { z } from "zod";
import { bearerFacts } from "./bearer";
import { primaryDb } from "./primary-db";

export function remyBearer(providerOptions: OAuthOptions<Array<Scope>>) {
  return {
    id: "remy-bearer",
    endpoints: {
      remyVerifyBearer: createAuthEndpoint.serverOnly(
        { method: "POST", body: z.object({ token: z.string().min(1) }) },
        async (ctx) => {
          try {
            const payload = await getOAuthProviderApi(
              ctx,
              providerOptions,
            ).requireActiveAccessToken(ctx.body.token);
            const userId = typeof payload.sub === "string" ? payload.sub : null;
            if (userId) {
              const disabled = await primaryDb()
                .select({ userId: disabledUser.userId })
                .from(disabledUser)
                .where(eq(disabledUser.userId, userId))
                .get();
              if (disabled) {
                return { facts: null };
              }
            }
            const user = userId ? await ctx.context.internalAdapter.findUserById(userId) : null;
            return { facts: bearerFacts(payload, user?.email) };
          } catch {
            // Unknown, expired, revoked or malformed: not a token /api/mcp takes.
            return { facts: null };
          }
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
