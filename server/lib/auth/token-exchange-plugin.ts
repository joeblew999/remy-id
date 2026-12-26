// The token-exchange grant as Better Auth sees it at config time (src/auth.ts): an
// @better-auth/oauth-provider extension whose handler loads the grant (src/lib/token-exchange.ts)
// on its first request. Void's auth guide: a helper that reaches @auth-schema loads inside a hook,
// because the generated schema does not exist yet on a fresh clone, when Void reads src/auth.ts to
// make it.
import type {
  OAuthExtensionGrantHandler,
  OAuthProviderExtension,
} from "@better-auth/oauth-provider";
import { TOKEN_EXCHANGE_GRANT } from "./grant-types";
import type { TokenExchangeDeps } from "./token-exchange";

export function tokenExchangeGrant(deps: TokenExchangeDeps): OAuthProviderExtension {
  let loaded: Promise<OAuthExtensionGrantHandler> | undefined;
  const grant = (): Promise<OAuthExtensionGrantHandler> => {
    loaded ??= import("./token-exchange").then(({ tokenExchange }) => {
      const handler = tokenExchange(deps).grants?.[TOKEN_EXCHANGE_GRANT];
      if (!handler) {
        throw new Error("remy-id: the token-exchange grant has no handler");
      }
      return handler;
    });
    return loaded;
  };
  return { grants: { [TOKEN_EXCHANGE_GRANT]: async (input) => (await grant())(input) } };
}
