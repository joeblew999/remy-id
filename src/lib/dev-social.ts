// Local dev only: Google and Apple WEB sign-in (and connecting them from /account,
// plans/mobile-sign-in.md "One person, several sign-in methods") against `bun run fake:providers`
// (cli/fake-providers.ts), so the whole round trip runs on a laptop with no Google or Apple
// account. src/auth.ts adds this plugin only on a local Remy ID (http://localhost); it does
// nothing unless the fakes registered themselves in the local D1 (src/lib/dev-providers.ts).
//
// It swaps Better Auth's Google and Apple providers for the same providers whose authorize URL is
// the fake's `/web/<provider>/authorize` (which signs the person in at once and redirects back with
// a code) and whose code exchange goes to the fake's token endpoint: fake Apple's real
// /auth/token (client secret minted from the fake team's key, so a later revoke works) and fake
// Google's https://oauth2.googleapis.com/token. Everything else is Better Auth's own code.
import type { BetterAuthPlugin } from "better-auth";
import { validateAuthorizationCode } from "better-auth/oauth2";
import type { OAuthProvider } from "better-auth/oauth2";
import { socialProviders } from "better-auth/social-providers";
import type { D1DatabaseLike } from "./admin";
import { appleClientSecret } from "./apple";
import { devProviders } from "./dev-providers";
import type { DevProviders } from "./dev-providers";

/** The client id a local Remy ID without Google credentials uses with the fake Google. */
export const DEV_GOOGLE_CLIENT_ID = "remy-id-local.apps.googleusercontent.test";

/** Where the fake serves each provider's web authorize page and token endpoint. */
export function devWebEndpoints(dev: DevProviders, provider: "google" | "apple") {
  return {
    authorize: `${dev.url}/web/${provider}/authorize`,
    token: provider === "apple" ? `${dev.url}/apple/auth/token` : `${dev.url}/google-oauth/token`,
  };
}

function viaFake(
  provider: OAuthProvider,
  dev: DevProviders,
  id: "google" | "apple",
  credentials: { clientId: string; clientSecret: string },
): OAuthProvider {
  const endpoints = devWebEndpoints(dev, id);
  return {
    ...provider,
    async createAuthorizationURL(data) {
      const real = await provider.createAuthorizationURL(data);
      return new URL(`${endpoints.authorize}${real.search}`);
    },
    validateAuthorizationCode: ({ code, codeVerifier, redirectURI }) =>
      validateAuthorizationCode({
        code,
        codeVerifier,
        redirectURI,
        options: credentials,
        tokenEndpoint: endpoints.token,
      }),
  };
}

/** The dev-only plugin; `requestUrl` decides (a deployed Remy ID never adds it anyway). */
export function devSocialSignIn(input: {
  db: D1DatabaseLike | undefined;
  requestUrl: string | null | undefined;
}) {
  return {
    id: "remy-dev-social",
    init: async (ctx) => {
      const dev = await devProviders(input.db, input.requestUrl);
      if (!dev) {
        return {};
      }
      const others = ctx.socialProviders.filter((p) => p.id !== "google" && p.id !== "apple");
      const google = ctx.socialProviders.find((p) => p.id === "google");
      const googleCredentials = {
        clientId: String(google?.options?.clientId ?? DEV_GOOGLE_CLIENT_ID),
        clientSecret: String(google?.options?.clientSecret ?? "local-dev"),
      };
      const fakes: Array<OAuthProvider> = [
        viaFake(
          google ?? socialProviders.google(googleCredentials),
          dev,
          "google",
          googleCredentials,
        ),
      ];
      if (dev.apple) {
        const appleCredentials = {
          clientId: dev.apple.servicesId,
          clientSecret: await appleClientSecret(dev.apple, dev.apple.servicesId),
        };
        fakes.push(
          viaFake(socialProviders.apple(appleCredentials), dev, "apple", appleCredentials),
        );
      }
      return { context: { socialProviders: [...others, ...fakes] } };
    },
  } satisfies BetterAuthPlugin;
}
